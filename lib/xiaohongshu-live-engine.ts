// lib/xiaohongshu-live-engine.ts
// 小红书 Phase 4+ 双模式实时直播 AI 导演与三级生图引擎：
// 1. 全链路（广场 / 弹幕批次 / 角色与 NPC 主播 / 角色空降 / 角色与 NPC 上麦 / PK 推演 / NPC 人设）
//    100% 统一走 assembleXhsPresetTaskPayload / assemblePromptPayload + 当前激活预设（严禁升级 BUILTIN_PRESET_VERSION）；
// 2. 支持视频露脸直播（video）与语音声控/电台直播（audio）双模式，NPC 主播人设一次生成全站持久化；
// 3. 视频直播三级生图策略（首帧定妆 / 手动抓拍 / 剧情变化自动重绘）复用 image-generation-service，未配静默降级，退房/切后台 epoch 取消防写脏；
// 4. 角色直播间打赏严格走 chargeCharacterRealAccountForLiveGift() 真实扣款、25% 流动资金上限与已上架礼物过滤。

import { jsonrepair } from "jsonrepair";
import { getChatImageFromIndexedDB } from "./chat-asset-storage";
import { loadCharacters } from "./character-storage";
import type { Character } from "./character-types";
import { sendLLMRequest } from "./chat-engine";
import {
  generateImageFromConfiguredApi,
  resolveConfiguredImageGenerationSettings,
} from "./image-generation-service";
import { loadMediaBlob } from "./media-cache-storage";
import { cleanStreamText } from "./stream-preview";
import { makeXiaohongshuNpcId } from "./xiaohongshu-storage";
import {
  DEFAULT_XIAOHONGSHU_NPC_LIVE_DANMAKU_PROMPT,
  DEFAULT_XIAOHONGSHU_NPC_LIVE_PLAZA_PROMPT,
} from "./xiaohongshu-types";
import {
  chargeCharacterRealAccountForLiveGift,
  creditHostBeansForLiveGift,
  getEffectiveXhsGifts,
} from "./xiaohongshu-economy";
import {
  DEFAULT_XHS_LIVE_DIRECTOR_RULE_TEXT,
  assembleXhsCharacterTaskPayload,
  assembleXhsPresetTaskPayload,
  formatXhsWorldviewContext,
} from "./xiaohongshu-v2-engine";
import { getProactiveScheduleBlock } from "./life-engine-storage";
import { recordXiaohongshuLiveWatchDecisionEvent } from "./xiaohongshu-memory";
import {
  buildXhsHotTrendsPromptBlock,
  canCharacterHostLiveInWorld,
  collectAllXhsAccountDisplayNames,
  findMatchingCharacterForXhsActor,
  getActiveXhsUserAccount,
  getCharacterXhsRosterEntry,
  getLiveRoomByIdV2,
  isCharacterInOwnerXhsWorld,
  isXhsAccountHiddenMask,
  listFollowerCharacterIdsForUserAccount,
  loadXhsAccountsBucket,
  loadXhsAutoActivityConfig,
  loadXhsCoreBucket,
  loadXhsLiveBucket,
  loadXhsLivePreferences,
  mergeLiveContributorsV2,
  notifyFollowersOfLiveStart,
  pickXhsDefaultAvatar,
  resolveCurrentXhsOwnerUserId,
  resolveXhsWorldviewIdForOwner,
  saveXhsLiveBucket,
  settleExpiredLiveRooms,
  upsertLiveRoomV2,
  upsertNpcAccountLivePersona,
} from "./xiaohongshu-v2-storage";
import type {
  XhsAccountProfile,
  XhsLiveBroadcastType,
  XhsLiveDanmakuItem,
  XhsLiveMicSlot,
  XhsLiveRoomV2,
  XhsLiveStageHistoryItem,
  XhsNpcLivePersona,
} from "./xiaohongshu-v2-types";

function makeId(prefix: string): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return `${prefix}_${crypto.randomUUID().slice(0, 12)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function cleanText(value: unknown, maxLength: number): string {
  return String(value ?? "").replace(/\u0000/g, "").trim().slice(0, maxLength);
}

function parseIntClamped(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" ? value : Number(String(value ?? "").replace(/[,，\s]/g, ""));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function formatNpcLivePersonaForPrompt(persona?: XhsNpcLivePersona | null): string {
  if (!persona) return "";
  return [
    "<npc_host_live_persona>",
    `性格与直播风格：${persona.personality}`,
    `固定外貌与穿搭锚点：${persona.appearancePrompt}`,
    `声线与说话节奏：${persona.voiceStyle}`,
    `标志口头禅：${persona.catchphrase}`,
    persona.liveTags.length > 0 ? `擅长话题标签：${persona.liveTags.join("、")}` : "",
    "要求：请始终保持上述性格、声线、口头禅与外貌设定前后一致。",
    "</npc_host_live_persona>",
  ].filter(Boolean).join("\n");
}

function summarizeNpcLivePersona(persona?: XhsNpcLivePersona | null): string | undefined {
  if (!persona) return undefined;
  const parts = [
    persona.voiceStyle ? persona.voiceStyle.slice(0, 26) : "",
    persona.personality ? persona.personality.slice(0, 48) : "",
  ].filter(Boolean);
  return parts.join(" · ") || undefined;
}

function normalizeNpcLivePersonaRaw(
  raw: unknown,
  fallbackCategory = "闲聊",
): XhsNpcLivePersona | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const personality = cleanText(rec.personality, 240);
  const appearancePrompt = cleanText(rec.appearancePrompt, 360);
  const voiceStyle = cleanText(rec.voiceStyle, 140);
  const catchphrase = cleanText(rec.catchphrase, 60);
  const liveTags = Array.isArray(rec.liveTags)
    ? Array.from(new Set(rec.liveTags.map(t => cleanText(t, 18)).filter(Boolean))).slice(0, 6)
    : [];
  if (!personality && !appearancePrompt && !voiceStyle) return null;
  return {
    personality: personality || `接地气爱聊天的「${fallbackCategory}」区主播，反应快、会接弹幕梗`,
    appearancePrompt:
      appearancePrompt
      || "candid vertical smartphone livestream portrait of a stylish young East Asian streamer in cozy warm indoor room, soft desk lamp lighting, natural expression",
    voiceStyle: voiceStyle || "松弛自然的日常聊天声线，带点笑意",
    catchphrase: catchphrase || "宝子们今天过得怎么样",
    liveTags: liveTags.length > 0 ? liveTags : [fallbackCategory],
    generatedAt: new Date().toISOString(),
  };
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("图片读取失败"));
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.readAsDataURL(blob);
  });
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
  if (start < 0 || end <= start) throw new Error("模型未返回有效 JSON");
  const parsed = JSON.parse(jsonrepair(stripped.slice(start, end + 1)));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("返回 JSON 非对象结构");
  }
  return parsed as Record<string, unknown>;
}

/** 挑选角色进入直播间使用的账号（自主遵循角色已生成的公开大号/隐藏马甲策略，绝不剧透） */
function resolveCharacterLiveIdentity(
  ownerUserId: string,
  character: Character,
  preferMask = false,
): { accountId: string; nickname: string; avatar: string; wealthLevel: number; isHiddenMask: boolean } {
  const accountsBucket = loadXhsAccountsBucket(ownerUserId);
  const roster = getCharacterXhsRosterEntry(ownerUserId, character.id, accountsBucket);

  const pickAccount = (acc: XhsAccountProfile) => ({
    accountId: acc.id,
    nickname: acc.nickname,
    avatar: acc.avatar,
    wealthLevel: acc.wealthLevel || 12,
    isHiddenMask: isXhsAccountHiddenMask(acc, ownerUserId),
  });

  if (preferMask && roster.hiddenAccounts.length > 0) {
    return pickAccount(roster.hiddenAccounts[0]);
  }
  if (!preferMask && roster.publicAccount) {
    return pickAccount(roster.publicAccount);
  }
  if (roster.hiddenAccounts.length > 0) {
    return pickAccount(roster.hiddenAccounts[0]);
  }
  if (roster.publicAccount) {
    return pickAccount(roster.publicAccount);
  }
  // 若角色尚未在小红书初始化过档案，临时使用自然身份占位但不破坏已生成体系
  return {
    accountId: `char_${character.id}_main`,
    nickname: character.name,
    avatar: character.avatar || pickXhsDefaultAvatar(`char:${character.id}`),
    wealthLevel: 15,
    isHiddenMask: false,
  };
}

// ── 0. NPC 主播人设「一次生成、全站持久化」（缺失时自动走统一预设补齐并落盘） ──

export async function ensureNpcHostLivePersonaWithAI(params: {
  ownerUserId?: string;
  accountId: string;
  nickname: string;
  title?: string;
  category?: string;
  themePrompt?: string;
  broadcastType?: XhsLiveBroadcastType;
  signal?: AbortSignal;
}): Promise<XhsNpcLivePersona | null> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const accountsBucket = loadXhsAccountsBucket(ownerUserId);
  const existing = accountsBucket.accounts[params.accountId];

  // 真实角色或用户账号不走 NPC livePersona
  if (existing && existing.kind !== "npc") {
    return null;
  }
  if (existing?.livePersona?.personality && existing?.livePersona?.appearancePrompt) {
    return existing.livePersona;
  }
  // 防克隆：若命中真实角色真名/公开账号，不生成 NPC 人设
  const matchedChar = findMatchingCharacterForXhsActor(
    ownerUserId,
    { accountId: params.accountId, authorType: "npc", authorName: params.nickname },
    accountsBucket,
  );
  if (matchedChar) {
    return null;
  }

  const core = loadXhsCoreBucket(ownerUserId);
  const worldviewBlock = formatXhsWorldviewContext(core.worldview);
  const category = cleanText(params.category, 14) || "闲聊";
  const broadcastType: XhsLiveBroadcastType = params.broadcastType === "audio" ? "audio" : "video";

  const taskInstruction = [
    "<xiaohongshu_live_npc_persona_init>",
    worldviewBlock,
    `请为小红书 NPC 主播「${params.nickname}」构建一份持久化直播人设（将用于本次及后续直播互动、视频出镜生图锚定、主页与下播私信保持前后一致）。`,
    params.title ? `当前直播间标题：《${params.title}》（分区：${category}，模式：${broadcastType === "audio" ? "语音声控/电台" : "视频露脸"}）` : "",
    params.themePrompt ? `直播氛围线索：${params.themePrompt}` : "",
    existing?.bio ? `已有主页简介：${existing.bio}` : "",
    "",
    "要求：",
    "- personality：真实立体的主播性格、营业风格与脾气特点（30~100字）；",
    "- appearancePrompt：固定外貌、发型、五官气质、常穿穿搭与直播间背景光线的具体英文/中英混合视觉描述（供生图 API 锚定防换头，50~180字）；",
    "- voiceStyle：声线质感、语速、口音或电台氛围特点（15~60字）；",
    "- catchphrase：1 句自然口头禅（4~24字）；",
    "- liveTags：2~4 个短标签。",
    "",
    "只输出严格 JSON 对象，不要 Markdown 代码块或任何解释：",
    '{"personality":"...","appearancePrompt":"...","voiceStyle":"...","catchphrase":"...","liveTags":["标签1","标签2"]}',
    "</xiaohongshu_live_npc_persona_init>",
  ].filter(Boolean).join("\n");

  const assembled = await assembleXhsPresetTaskPayload({
    ownerUserId,
    virtualActorName: params.nickname,
    taskIdentifier: "xhs_v2_live_npc_persona",
    taskName: "▸ 小红书 v2 · NPC 主播人设持久化",
    taskTags: ["xiaohongshu", "xhs_live", "xhs_live_persona"],
    builtinRuleIdentifier: "xiaohongshu_v2_live_director_and_stage",
    fallbackRuleText: DEFAULT_XHS_LIVE_DIRECTOR_RULE_TEXT,
    taskInstruction,
    extraWorldBookContext: `小红书主播 ${params.nickname} ${params.title || ""} ${category}`,
  });

  const raw = await sendLLMRequest(
    assembled.apiConfig,
    assembled.preset,
    assembled.messages,
    assembled.regexes,
    { characterName: `小红书主播人设:${params.nickname}`, userName: assembled.userName },
    { appId: "xiaohongshu", appTags: ["xiaohongshu", "xhs_live_persona"], skipOutputRegex: true, signal: params.signal },
  );
  if (params.signal?.aborted) return null;

  const parsed = parseLooseJsonObject(raw);
  const persona = normalizeNpcLivePersonaRaw(parsed, category);
  if (!persona) return null;

  upsertNpcAccountLivePersona(ownerUserId, params.accountId, persona, {
    nickname: params.nickname,
    avatar: existing?.avatar || pickXhsDefaultAvatar(`npc:${params.nickname}`),
    tags: persona.liveTags,
  });
  return persona;
}

// ── 1. 生成实时直播广场列表（100% 统一预设 + 视频/语音双模式混合 + NPC 人设落盘） ──

export async function generateLivePlazaRoomsWithAI(
  ownerUserId = resolveCurrentXhsOwnerUserId(),
): Promise<XhsLiveRoomV2[]> {
  const core = loadXhsCoreBucket(ownerUserId);
  const accountsBucket = loadXhsAccountsBucket(ownerUserId);
  const worldviewBlock = formatXhsWorldviewContext(core.worldview);
  const allChars = loadCharacters();
  const reservedNames = collectAllXhsAccountDisplayNames(ownerUserId);
  const reservedSet = new Set(reservedNames.map(n => n.toLowerCase()));

  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const hotTrendsBlock = buildXhsHotTrendsPromptBlock(worldviewId, { limit: 6, mode: "xhs_internal" });
  // 刷新广场前先结算过期直播间（不额外烧 LLM，保护围观态）
  settleExpiredLiveRooms(worldviewId);

  // 严格只从「参与当前世界 + 公开大号 + 允许开播（手动覆盖不为 never 且人设意愿不为 never）」的角色中挑选候选
  const publicCharCandidates = allChars
    .map(c => ({ char: c, roster: getCharacterXhsRosterEntry(ownerUserId, c.id, accountsBucket) }))
    .filter(item => canCharacterHostLiveInWorld(worldviewId, item.char, item.roster.publicAccount))
    .slice(0, 2);

  const charHintLines = publicCharCandidates.map(
    item => `- characterId: ${item.char.id}，公开昵称: ${item.roster.publicAccount!.nickname}，标签: ${item.roster.publicAccount!.tags.join("、") || "日常"}`,
  );

  // 收集部分已有持久化 livePersona 的熟脸 NPC 主播，允许模型偶尔让老面孔返场开播保持世界连贯感
  const knownNpcHosts = Object.values(accountsBucket.accounts)
    .filter(acc => acc.kind === "npc" && acc.livePersona?.personality)
    .slice(0, 4);
  const knownNpcHints = knownNpcHosts.map(
    acc => `- ${acc.nickname}（${acc.livePersona!.voiceStyle}；标签：${acc.livePersona!.liveTags.join("、") || "日常"}）`,
  );

  const livePlazaPrompt = (core.settings.npcLivePlazaPrompt || "").trim() || DEFAULT_XIAOHONGSHU_NPC_LIVE_PLAZA_PROMPT;
  const taskInstruction = [
    livePlazaPrompt,
    worldviewBlock,
    hotTrendsBlock,
    "<xiaohongshu_npc_identity_guard>",
    "以下名字属于真实用户或角色，普通 NPC 主播严禁冒用：",
    reservedNames.length > 0 ? reservedNames.map(n => `- ${n}`).join("\n") : "- 暂无",
    "</xiaohongshu_npc_identity_guard>",
    "",
    "请生成 4~5 个正在热播的小红书直播间，自然混合「视频露脸直播（broadcastType: \"video\"，2~3 个）」与「语音声控/深夜电台房（broadcastType: \"audio\"，1~2 个）」（覆盖闲聊、深夜电台、穿搭颜值、才艺弹唱、职场吐槽、情感连麦等贴合当前世界观的分区）。",
    charHintLines.length > 0
      ? `如果合适，可让以下 1 位公开角色正在开播（填对应 characterId，livePersona 留 null），其余为高活人感 NPC 主播（characterId 留空，并补齐 livePersona）：\n${charHintLines.join("\n")}`
      : "本次全部生成高活人感 NPC 主播（characterId 留空，并补齐 livePersona）。",
    knownNpcHints.length > 0
      ? `以下为站内已存在人设的老面孔 NPC 主播，可按需让其中 0~1 位返场开播（其余新创）：\n${knownNpcHints.join("\n")}`
      : "",
    "",
    "只输出严格 JSON 对象，不要 Markdown 代码块或任何解释：",
    "{",
    '  "rooms": [',
    "    {",
    '      "characterId": "",',
    '      "broadcastType": "video 或 audio",',
    '      "hostNickname": "主播昵称",',
    '      "title": "吸引人点进来的直播标题（8~22字）",',
    '      "category": "分区短词（如 闲聊 / 深夜电台 / 才艺 / 情感连麦 / 穿搭）",',
    '      "themePrompt": "本场直播间氛围、正在聊的话题与画面感（25~60字）",',
    '      "stageCaption": "当前镜头/电台氛围极简微字幕（10~26字）",',
    '      "viewerCount": 320,',
    '      "openingSpeech": "主播刚说的一句开场白或接话",',
    '      "openingDanmaku": [{"senderName":"路人网名","wealthLevel":12,"text":"弹幕内容"}],',
    '      "livePersona": {"personality":"性格特点","appearancePrompt":"固定外貌穿搭与光线的具体视觉描述（英文或中英混合，供生图防换头）","voiceStyle":"声线与语速风格","catchphrase":"标志口头禅","liveTags":["标签1","标签2"]}',
    "    }",
    "  ]",
    "}",
    "{{xiaohongshuBilingualInstruction}}",
  ].filter(Boolean).join("\n");

  const assembled = await assembleXhsPresetTaskPayload({
    ownerUserId,
    virtualActorName: "小红书直播广场",
    taskIdentifier: "xhs_v2_live_plaza",
    taskName: "▸ 小红书 v2 · 实时直播广场生成",
    taskTags: ["xiaohongshu", "xhs_live", "xhs_live_plaza"],
    builtinRuleIdentifier: "xiaohongshu_v2_live_director_and_stage",
    fallbackRuleText: DEFAULT_XHS_LIVE_DIRECTOR_RULE_TEXT,
    taskInstruction,
    extraWorldBookContext: "小红书实时直播广场 视频直播 语音电台",
  });

  const raw = await sendLLMRequest(
    assembled.apiConfig,
    assembled.preset,
    assembled.messages,
    assembled.regexes,
    { characterName: "小红书直播广场", userName: assembled.userName },
    { appId: "xiaohongshu", appTags: ["xiaohongshu", "xhs_live_plaza"], skipOutputRegex: true },
  );

  const parsed = parseLooseJsonObject(raw);
  const rawRooms = Array.isArray(parsed.rooms) ? parsed.rooms : [];
  if (rawRooms.length === 0) throw new Error("未解析到在线直播间数据");

  const now = new Date().toISOString();
  const createdRooms: XhsLiveRoomV2[] = [];

  for (const rawItem of rawRooms.slice(0, 5)) {
    if (!rawItem || typeof rawItem !== "object") continue;
    const item = rawItem as Record<string, unknown>;
    const rawCharId = cleanText(item.characterId, 80);
    const matchedChar = rawCharId
      ? publicCharCandidates.find(c => c.char.id === rawCharId) ?? null
      : null;

    const category = cleanText(item.category, 14) || "闲聊";
    const rawType = cleanText(item.broadcastType, 12).toLowerCase();
    const broadcastType: XhsLiveBroadcastType =
      rawType === "audio" || rawType === "voice"
        ? "audio"
        : rawType === "video"
          ? "video"
          : /电台|语音|声控|连麦|哄睡|读文/.test(category)
            ? "audio"
            : "video";

    let hostAccountId = "";
    let hostNickname = cleanText(item.hostNickname, 40) || "小红薯主播";
    let hostAvatar = pickXhsDefaultAvatar(`live_host:${hostNickname}`);
    let hostCharacterId: string | undefined;
    let hostPersonaSummary: string | undefined;

    if (matchedChar && matchedChar.roster.publicAccount) {
      const pub = matchedChar.roster.publicAccount;
      hostAccountId = pub.id;
      hostNickname = pub.nickname;
      hostAvatar = pub.avatar;
      hostCharacterId = matchedChar.char.id;
    } else {
      // 防克隆 + 防冒用真实用户或角色姓名
      const existingNpcMatch = knownNpcHosts.find(
        acc => acc.nickname.toLowerCase() === hostNickname.toLowerCase(),
      );
      if (existingNpcMatch) {
        hostAccountId = existingNpcMatch.id;
        hostNickname = existingNpcMatch.nickname;
        hostAvatar = existingNpcMatch.avatar;
        hostPersonaSummary = summarizeNpcLivePersona(existingNpcMatch.livePersona);
      } else {
        if (
          reservedSet.has(hostNickname.toLowerCase())
          || findMatchingCharacterForXhsActor(ownerUserId, { authorType: "npc", authorName: hostNickname }, accountsBucket, allChars)
        ) {
          hostNickname = `${hostNickname.slice(0, 8)}Live`;
        }
        hostAccountId = makeXiaohongshuNpcId(hostNickname);
        hostAvatar = pickXhsDefaultAvatar(`npc:${hostNickname}`);

        // 复用或首次落盘 NPC 主播持久化人设
        const latestAccounts = loadXhsAccountsBucket(ownerUserId);
        const existingAcc = latestAccounts.accounts[hostAccountId];
        if (existingAcc?.livePersona?.personality) {
          hostAvatar = existingAcc.avatar || hostAvatar;
          hostPersonaSummary = summarizeNpcLivePersona(existingAcc.livePersona);
        } else {
          const parsedPersona = normalizeNpcLivePersonaRaw(item.livePersona, category);
          if (parsedPersona) {
            const savedAcc = upsertNpcAccountLivePersona(ownerUserId, hostAccountId, parsedPersona, {
              nickname: hostNickname,
              avatar: hostAvatar,
              bio: cleanText(item.themePrompt, 120),
              tags: parsedPersona.liveTags,
            });
            if (savedAcc) {
              hostAvatar = savedAcc.avatar || hostAvatar;
              hostPersonaSummary = summarizeNpcLivePersona(savedAcc.livePersona ?? parsedPersona);
            }
          }
        }
      }
    }

    const viewerCount = parseIntClamped(item.viewerCount, 28, 48000, 260);
    const openingSpeech = cleanText(item.openingSpeech, 180) || "欢迎新进来的宝子们，今天随便唠会儿嗑～";
    const stageCaption = cleanText(item.stageCaption, 100) || (
      broadcastType === "audio"
        ? "耳机收音安静通透，正轻声和大家唠嗑"
        : "暖光洒在桌前，正对着镜头笑着看弹幕"
    );

    const danmaku: XhsLiveDanmakuItem[] = [
      {
        id: makeId("dmk"),
        kind: "host_speech",
        senderAccountId: hostAccountId,
        senderName: hostNickname,
        text: openingSpeech,
        createdAt: now,
      },
    ];

    const rawDmks = Array.isArray(item.openingDanmaku) ? item.openingDanmaku : [];
    for (const d of rawDmks.slice(0, 4)) {
      if (!d || typeof d !== "object") continue;
      const dr = d as Record<string, unknown>;
      let sName = cleanText(dr.senderName, 36) || "围观薯";
      if (reservedSet.has(sName.toLowerCase())) sName = `吃瓜观众_${Math.floor(10 + Math.random() * 89)}`;
      const txt = cleanText(dr.text, 120);
      if (!txt) continue;
      danmaku.push({
        id: makeId("dmk"),
        kind: "chat",
        senderAccountId: makeXiaohongshuNpcId(sName),
        senderName: sName,
        wealthLevel: parseIntClamped(dr.wealthLevel, 1, 55, 6),
        text: txt,
        createdAt: now,
      });
    }

    createdRooms.push({
      id: makeId("xhs_live"),
      mode: "watch_host",
      broadcastType,
      hostAccountId,
      hostNickname,
      hostAvatar,
      hostCharacterId,
      title: cleanText(item.title, 44) || `${hostNickname}的直播间`,
      category,
      themePrompt: cleanText(item.themePrompt, 160) || "轻松互动唠嗑",
      stageCaption,
      ...(hostPersonaSummary ? { hostPersonaSummary } : {}),
      allowMic: true,
      status: "live",
      viewerCount,
      peakViewerCount: viewerCount,
      likeCount: parseIntClamped(viewerCount * 8, 80, 999999, 1200),
      earnedBeans: 0,
      newFollowersCount: 0,
      danmaku,
      contributors: [],
      micSlots: [],
      plannedDurationMin: 25 + Math.floor(Math.random() * 66),
      startedAt: now,
    });
  }

  // 合并进 live bucket（保留用户历史开播与已结束归档，刷新时把旧 watch_host 直播自然归档，不再永远挂着老房间）
  const liveBucket = loadXhsLiveBucket(ownerUserId);
  const archivedPrevious = liveBucket.rooms
    .filter(r => r.mode === "watch_host" && r.status === "live")
    .map((room) => {
      const startedMs = Date.parse(room.startedAt);
      const durationSec = Number.isFinite(startedMs) ? Math.max(120, Math.round((Date.now() - startedMs) / 1000)) : 1800;
      const top1 = [...(room.contributors ?? [])].sort((a, b) => b.totalCoins - a.totalCoins)[0];
      const peak = Math.max(room.peakViewerCount || 0, room.viewerCount || 0);
      const endSummary =
        room.endSummary
        || `本场「${room.category}」直播已结束，最高 ${peak} 人在线${top1 ? `，榜一「${top1.nickname}」贡献 ${top1.totalCoins} 薯币` : ""}。`;
      return {
        ...room,
        status: "ended" as const,
        endedAt: now,
        endedReason: "expired" as const,
        endSummary,
        summaryReport: room.summaryReport ?? {
          durationSec,
          peakViewerCount: peak,
          totalLikes: room.likeCount || 0,
          earnedBeans: room.earnedBeans || 0,
          withdrawableCny: Math.round(((room.earnedBeans || 0) * 0.5) / 10 * 100) / 100,
          newFollowersCount: room.newFollowersCount || 0,
          ...(top1 ? { topContributor: top1 } : {}),
          highlightHeadline: `${room.hostNickname}下播回顾`,
          highlightSummary: endSummary,
          involvedCharacterIds: room.hostCharacterId ? [room.hostCharacterId] : [],
          endedAt: now,
        },
      };
    });
  const preserved = liveBucket.rooms.filter(r => r.mode === "user_host" || r.status === "ended");
  saveXhsLiveBucket(ownerUserId, {
    ...liveBucket,
    rooms: [...createdRooms, ...preserved, ...archivedPrevious].slice(0, 32),
  });

  // 向同世界下关注了新开播主播的 user 私有桶投递非打断式「开播提醒」通知
  for (const room of createdRooms) {
    notifyFollowersOfLiveStart({
      worldviewId,
      room,
      hostAccountId: room.hostAccountId,
      hostCharacterId: room.hostCharacterId,
    });
  }
  return createdRooms;
}

// ── 2. 批式直播弹幕导演（一次生成 8~14 条分层弹幕，前端抖动播放，省 Token 高活人感） ──

export type XhsLiveDanmakuBatchResult = {
  items: XhsLiveDanmakuItem[];
  viewerDelta: number;
  likeDelta: number;
  newFollowersDelta: number;
  giftDrops: Array<{
    senderAccountId: string;
    senderName: string;
    avatar: string;
    wealthLevel: number;
    giftId: string;
    giftName: string;
    giftIcon: string;
    giftImageAssetId?: string;
    coins: number;
    characterId?: string;
    isHiddenMask?: boolean;
  }>;
  pkOpponentDelta?: number;
  pkMyDelta?: number;
  /** 本轮更新后的镜头/语音氛围微字幕 */
  stageCaption?: string;
  /** 仅视频直播：画面是否发生明显视觉变化（用于三级生图自动重绘判定） */
  sceneChangeDetected?: boolean;
  /** 仅视频直播且 sceneChangeDetected 为 true 时的具体重绘提示词 */
  sceneVisualPrompt?: string;
};

export async function generateLiveDanmakuBatchWithAI(params: {
  ownerUserId?: string;
  room: XhsLiveRoomV2;
  hostRecentLine?: string;
  hostActionLine?: string;
  triggerHint?: string;
  allowCharacterDropIn?: boolean;
  signal?: AbortSignal;
}): Promise<XhsLiveDanmakuBatchResult> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const core = loadXhsCoreBucket(ownerUserId);
  const accountsBucket = loadXhsAccountsBucket(ownerUserId);
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const worldviewBlock = formatXhsWorldviewContext(core.worldview);
  const hotTrendsBlock = buildXhsHotTrendsPromptBlock(worldviewId, { limit: 6, mode: "xhs_internal" });
  const reservedNames = collectAllXhsAccountDisplayNames(ownerUserId);
  const reservedSet = new Set(reservedNames.map(n => n.toLowerCase()));
  const broadcastType: XhsLiveBroadcastType = params.room.broadcastType === "audio" ? "audio" : "video";
  const hostAcc = accountsBucket.accounts[params.room.hostAccountId];
  const npcPersonaBlock = !params.room.hostCharacterId && hostAcc?.livePersona
    ? formatNpcLivePersonaForPrompt(hostAcc.livePersona)
    : "";

  const recentLog = params.room.danmaku
    .slice(-14)
    .map(d => `[${d.senderName}${d.wealthLevel ? ` Lv.${d.wealthLevel}` : ""}] ${d.text}`)
    .join("\n");

  const pkSummary = params.room.pkState?.status === "active"
    ? `当前正在与「${params.room.pkState.opponentNickname}」连麦 PK！我方血条 ${params.room.pkState.myScore} vs 对方 ${params.room.pkState.opponentScore}，观众在热烈拉票/起哄！`
    : "";
  const micSummary = params.room.micSlots.length > 0
    ? `当前连麦嘉宾：${params.room.micSlots.map(m => `${m.guestNickname}（最近发言：${m.recentLines.slice(-1)[0] || "刚上麦"}）`).join("、")}`
    : "";
  const bagSummary = params.room.luckyBag
    ? `直播间正在发福袋（${params.room.luckyBag.totalCoins} 薯币，口令：${params.room.luckyBag.keyword || "参与福袋"}），不少路人在刷口令抢福袋！`
    : "";

  const activeGifts = getEffectiveXhsGifts(ownerUserId, { includeHidden: false });
  const giftListStr = activeGifts.length > 0
    ? activeGifts.map(g => `${g.id}:${g.name}(${g.coins}币)`).join("、")
    : "（当前暂无上架礼物，本次不要触发送礼）";

  const liveDanmakuPrompt = (core.settings.npcLiveDanmakuPrompt || "").trim() || DEFAULT_XIAOHONGSHU_NPC_LIVE_DANMAKU_PROMPT;
  const taskInstruction = [
    liveDanmakuPrompt,
    worldviewBlock,
    hotTrendsBlock,
    npcPersonaBlock,
    "<xiaohongshu_npc_identity_guard>",
    "以下名字为真实用户或角色，普通路人观众严禁冒用：",
    reservedNames.length > 0 ? reservedNames.map(n => `- ${n}`).join("\n") : "- 暂无",
    "</xiaohongshu_npc_identity_guard>",
    "",
    `直播间信息：模式「${broadcastType === "audio" ? "语音声控/电台" : "视频露脸"}」，主播「${params.room.hostNickname}」，标题「${params.room.title}」，分区「${params.room.category}」，主题「${params.room.themePrompt}」，当前在线 ${params.room.viewerCount} 人。`,
    params.room.stageCaption ? `当前舞台状态：${params.room.stageCaption}` : "",
    pkSummary,
    micSummary,
    bagSummary,
    params.hostRecentLine ? `主播刚刚发言：“${params.hostRecentLine}”` : "",
    params.hostActionLine ? `主播刚刚动作/整活：${params.hostActionLine}` : "",
    params.triggerHint ? `当前触发事件：${params.triggerHint}` : "",
    `近期弹幕上下文：\n${recentLog || "（刚开播，观众陆续涌入）"}`,
    "",
    "请生成接下来一轮的 8~12 条实时滚动弹幕，要求活人感爆棚：",
    "- 身份多元：真爱粉、搞笑接梗路人、偶发嘴毒黑粉/杠精、Lv.30~55 高等级大佬/富婆进场飘屏；",
    "- 每条弹幕短平快、口语化（3~24字），紧扣主播刚刚说的话、做的动作、PK 战况或福袋口令，绝不官腔不念经；",
    `- 其中 1~2 条可为观众刷礼物（kind 设为 "gift"，giftId 从以下选：${giftListStr}，普通路人大多刷低价亲民礼，偶尔 Lv.30+ 大佬刷高价浪漫/排面礼）；`,
    "- 其中 1 条可为高等级大佬进场特效（kind 设为 \"enter_vip\"，wealthLevel 在 31~58 之间）；",
    broadcastType === "video"
      ? "- 可输出 stageCaption（10~26字画面状态微字幕）；仅当主播动作或情境出现明显视觉变化（如换装、靠近镜头、展示物品、PK 整活惩罚、切场景）时设 sceneChangeDetected: true 并填具体 sceneVisualPrompt，否则设 false。"
      : "- 当前为语音直播，可输出 stageCaption 描述声音与电台氛围，sceneChangeDetected 必须为 false，sceneVisualPrompt 留空。",
    "",
    "只输出严格 JSON 对象，不要 Markdown 代码块或解释：",
    "{",
    '  "viewerDelta": 28,',
    '  "likeDelta": 160,',
    '  "newFollowersDelta": 3,',
    '  "pkOpponentDelta": 0,',
    '  "stageCaption": "可选极简画面/声音状态微字幕",',
    '  "sceneChangeDetected": false,',
    '  "sceneVisualPrompt": "",',
    '  "events": [',
    '    {"kind":"chat | enter_vip | gift","senderName":"网友名","wealthLevel":12,"fanBadge":"可选粉丝牌如真爱粉","text":"弹幕内容","giftId":""}',
    "  ]",
    "}",
    "{{xiaohongshuBilingualInstruction}}",
  ].filter(Boolean).join("\n");

  const assembled = await assembleXhsPresetTaskPayload({
    ownerUserId,
    virtualActorName: `直播导演:${params.room.hostNickname}`,
    virtualActorPersona: npcPersonaBlock || undefined,
    taskIdentifier: "xhs_v2_live_danmaku_batch",
    taskName: "▸ 小红书 v2 · 直播间批式弹幕导演",
    taskTags: ["xiaohongshu", "xhs_live", "xhs_live_danmaku"],
    builtinRuleIdentifier: "xiaohongshu_v2_live_director_and_stage",
    fallbackRuleText: DEFAULT_XHS_LIVE_DIRECTOR_RULE_TEXT,
    taskInstruction,
    extraWorldBookContext: `小红书直播 ${params.room.title} ${params.hostRecentLine || ""} ${params.hostActionLine || ""}`,
  });

  const raw = await sendLLMRequest(
    assembled.apiConfig,
    assembled.preset,
    assembled.messages,
    assembled.regexes,
    { characterName: `小红书直播弹幕:${params.room.title}`, userName: assembled.userName },
    { appId: "xiaohongshu", appTags: ["xiaohongshu", "xhs_live_danmaku"], skipOutputRegex: true, signal: params.signal },
  );
  if (params.signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }

  const parsed = parseLooseJsonObject(raw);
  const rawEvents = Array.isArray(parsed.events) ? parsed.events : [];
  const now = new Date().toISOString();
  const items: XhsLiveDanmakuItem[] = [];
  const giftDrops: XhsLiveDanmakuBatchResult["giftDrops"] = [];
  let pkMyDelta = 0;

  for (const ev of rawEvents.slice(0, 12)) {
    if (!ev || typeof ev !== "object") continue;
    const rec = ev as Record<string, unknown>;
    let senderName = cleanText(rec.senderName, 36) || "直播观众";
    if (reservedSet.has(senderName.toLowerCase())) {
      senderName = `热心观众_${Math.floor(100 + Math.random() * 899)}`;
    }
    const senderAccountId = makeXiaohongshuNpcId(senderName);
    const kindRaw = cleanText(rec.kind, 16);
    const wealthLevel = parseIntClamped(rec.wealthLevel, 1, 58, kindRaw === "enter_vip" ? 36 : 8);
    const fanBadge = cleanText(rec.fanBadge, 10) || undefined;

    if (kindRaw === "gift") {
      if (activeGifts.length === 0) continue;
      const rawGiftId = cleanText(rec.giftId, 64);
      const gift = activeGifts.find(g => g.id === rawGiftId) ?? activeGifts[0];
      const giftCoins = gift.coins;
      const text = cleanText(rec.text, 80) || `送出了 ${gift.icon} ${gift.name}`;
      items.push({
        id: makeId("dmk"),
        kind: "gift",
        senderAccountId,
        senderName,
        wealthLevel,
        fanBadge,
        text,
        giftId: gift.id,
        giftName: gift.name,
        giftIcon: gift.icon,
        ...(gift.imageAssetId ? { giftImageAssetId: gift.imageAssetId } : {}),
        giftCoins,
        giftCount: 1,
        createdAt: now,
      });
      giftDrops.push({
        senderAccountId,
        senderName,
        avatar: pickXhsDefaultAvatar(`npc:${senderName}`),
        wealthLevel,
        giftId: gift.id,
        giftName: gift.name,
        giftIcon: gift.icon,
        ...(gift.imageAssetId ? { giftImageAssetId: gift.imageAssetId } : {}),
        coins: giftCoins,
      });
      if (params.room.pkState?.status === "active") pkMyDelta += giftCoins;
    } else if (kindRaw === "enter_vip") {
      items.push({
        id: makeId("dmk"),
        kind: "enter_vip",
        senderAccountId,
        senderName,
        wealthLevel: Math.max(20, wealthLevel),
        fanBadge,
        text: cleanText(rec.text, 60) || "驾临直播间",
        createdAt: now,
      });
    } else {
      const txt = cleanText(rec.text, 120);
      if (!txt) continue;
      items.push({
        id: makeId("dmk"),
        kind: "chat",
        senderAccountId,
        senderName,
        wealthLevel,
        fanBadge,
        text: txt,
        createdAt: now,
      });
    }
  }

  // ── 角色空降直播间（100% 走 assembleXhsCharacterTaskPayload + 真实账户扣款 + 严格世界角色白名单） ──
  if (params.allowCharacterDropIn && params.room.mode === "user_host") {
    const participantIds = core.settings.participantCharacterIds;
    const allChars = loadCharacters().filter(c => isCharacterInOwnerXhsWorld(ownerUserId, c.id));
    const pool = participantIds.length > 0
      ? allChars.filter(c => participantIds.includes(c.id))
      : allChars.slice(0, 3);
    const chosenChar = pool.length > 0 ? pool[Math.floor(Math.random() * pool.length)] : null;

    if (chosenChar) {
      const charLiveId = resolveCharacterLiveIdentity(ownerUserId, chosenChar, false);
      const charTask = [
        "<xiaohongshu_live_character_dropin>",
        "你刷小红书时刷到了 {{user}} 正在开的实时直播间！",
        worldviewBlock,
        hotTrendsBlock,
        `直播间标题：《${params.room.title}》（分区：${params.room.category}，主题：${params.room.themePrompt}）`,
        params.hostRecentLine ? `主播 {{user}} 刚刚说：“${params.hostRecentLine}”` : "",
        params.hostActionLine ? `主播刚刚动作：${params.hostActionLine}` : "",
        pkSummary,
        `你本次进直播间的小红书身份：${charLiveId.nickname}（${charLiveId.isHiddenMask ? "隐藏马甲，严禁自爆真名，用语气和小细节暗戳戳互动" : "你的公开账号"}）`,
        "",
        "请根据 {{char}} 的人设、与 {{user}} 的当前关系、以及你的真实财务状况决定：",
        "1. 发 1~2 条真实弹幕（简短有活人感，符合人设）；",
        `2. 是否刷 1 个礼物（sendGift: true/false，giftId 从 ${giftListStr} 中按你真实消费观挑选，手头紧/节俭绝不要乱刷高价礼物）。`,
        '只输出严格 JSON：{"danmaku":["弹幕1"],"sendGift":false,"giftId":"gift_coffee","giftMessage":""}',
        "{{xiaohongshuBilingualInstruction}}",
        "</xiaohongshu_live_character_dropin>",
      ].filter(Boolean).join("\n");

      try {
        const assembled = await assembleXhsCharacterTaskPayload({
          characterId: chosenChar.id,
          ownerUserId,
          taskIdentifier: "xhs_v2_live_dropin",
          taskName: "▸ 小红书 v2 · 角色空降直播间",
          taskTags: ["xiaohongshu", "xhs_live", "xhs_live_dropin"],
          builtinRuleIdentifier: "xiaohongshu_v2_live_interaction",
          taskInstruction: charTask,
          extraWorldBookContext: `小红书直播 ${params.room.title} ${params.hostRecentLine || ""}`,
        });
        const charRaw = await sendLLMRequest(
          assembled.apiConfig,
          assembled.preset,
          assembled.messages,
          assembled.regexes,
          { characterName: `小红书直播空降:${chosenChar.name}`, userName: assembled.userName },
          { appId: "xiaohongshu", appTags: ["xiaohongshu", "xhs_live_dropin"], skipOutputRegex: true, signal: params.signal },
        );
        if (params.signal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        const charParsed = parseLooseJsonObject(charRaw);
        const charDmks = Array.isArray(charParsed.danmaku)
          ? charParsed.danmaku.map(s => cleanText(s, 120)).filter(Boolean).slice(0, 2)
          : [];

        if (charLiveId.wealthLevel >= 20) {
          items.unshift({
            id: makeId("dmk"),
            kind: "enter_vip",
            senderAccountId: charLiveId.accountId,
            senderName: charLiveId.nickname,
            wealthLevel: charLiveId.wealthLevel,
            text: "进入直播间",
            createdAt: now,
          });
        }

        for (const line of charDmks) {
          items.push({
            id: makeId("dmk"),
            kind: "chat",
            senderAccountId: charLiveId.accountId,
            senderName: charLiveId.nickname,
            wealthLevel: charLiveId.wealthLevel,
            text: line,
            createdAt: now,
          });
        }

        // 角色打赏严格走真实 char:<id> 扣款、已上架过滤与财力上限校验！
        if (charParsed.sendGift === true) {
          const chargeRes = chargeCharacterRealAccountForLiveGift({
            ownerUserId,
            characterId: chosenChar.id,
            desiredGiftId: cleanText(charParsed.giftId, 64),
            hostNickname: params.room.hostNickname,
          });
          if (chargeRes.ok && chargeRes.gift) {
            const g = chargeRes.gift;
            items.push({
              id: makeId("dmk"),
              kind: "gift",
              senderAccountId: charLiveId.accountId,
              senderName: charLiveId.nickname,
              wealthLevel: charLiveId.wealthLevel,
              text: cleanText(charParsed.giftMessage, 80) || `豪气送出 ${g.icon} ${g.name}`,
              giftId: g.id,
              giftName: g.name,
              giftIcon: g.icon,
              ...(g.imageAssetId ? { giftImageAssetId: g.imageAssetId } : {}),
              giftCoins: g.coins,
              giftCount: 1,
              createdAt: now,
            });
            giftDrops.push({
              senderAccountId: charLiveId.accountId,
              senderName: charLiveId.nickname,
              avatar: charLiveId.avatar,
              wealthLevel: charLiveId.wealthLevel,
              giftId: g.id,
              giftName: g.name,
              giftIcon: g.icon,
              ...(g.imageAssetId ? { giftImageAssetId: g.imageAssetId } : {}),
              coins: g.coins,
              characterId: chosenChar.id,
              isHiddenMask: charLiveId.isHiddenMask,
            });
            if (params.room.pkState?.status === "active") pkMyDelta += g.coins;
          }
        }
      } catch (err) {
        console.warn("[XiaohongshuLive] Character drop-in skipped:", err);
      }
    }
  }

  if (params.signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }

  // 主播端收礼全部实时入账可提现收益池
  if (params.room.mode === "user_host") {
    for (const drop of giftDrops) {
      creditHostBeansForLiveGift({
        ownerUserId,
        beans: drop.coins,
        senderName: drop.senderName,
        giftName: drop.giftName,
        count: 1,
      });
    }
  }

  const stageCaption = cleanText(parsed.stageCaption, 100) || undefined;
  const sceneChangeDetected = broadcastType === "video" && parsed.sceneChangeDetected === true;
  const sceneVisualPrompt = sceneChangeDetected
    ? cleanText(parsed.sceneVisualPrompt, 360) || undefined
    : undefined;

  return {
    items,
    viewerDelta: parseIntClamped(parsed.viewerDelta, -40, 260, 18),
    likeDelta: parseIntClamped(parsed.likeDelta, 10, 2000, 120),
    newFollowersDelta: parseIntClamped(parsed.newFollowersDelta, 0, 18, 2),
    giftDrops,
    pkOpponentDelta: params.room.pkState?.status === "active"
      ? parseIntClamped(parsed.pkOpponentDelta, 0, 3500, Math.round(120 + Math.random() * 480))
      : 0,
    pkMyDelta,
    stageCaption,
    sceneChangeDetected,
    sceneVisualPrompt,
  };
}

// ── 3. 围观角色 / NPC 直播时，主播实时回应用户弹幕或打赏（100% 统一预设 + NPC 人设复用） ──

export async function generateWatchRoomHostResponseWithAI(params: {
  ownerUserId?: string;
  room: XhsLiveRoomV2;
  userNickname: string;
  userWealthLevel: number;
  userDanmaku?: string;
  userGift?: { name: string; icon: string; coins: number; count: number };
  signal?: AbortSignal;
}): Promise<{
  hostSpeech: string;
  hostAction?: string;
  crowdDanmaku: XhsLiveDanmakuItem[];
  stageCaption?: string;
  sceneChangeDetected?: boolean;
  sceneVisualPrompt?: string;
  resolvedPersonaSummary?: string;
}> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const core = loadXhsCoreBucket(ownerUserId);
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const worldviewBlock = formatXhsWorldviewContext(core.worldview);
  const hotTrendsBlock = buildXhsHotTrendsPromptBlock(worldviewId, { limit: 6, mode: "xhs_internal" });
  const broadcastType: XhsLiveBroadcastType = params.room.broadcastType === "audio" ? "audio" : "video";
  const recentLog = params.room.danmaku.slice(-10).map(d => `[${d.senderName}] ${d.text}`).join("\n");
  const userActionDesc = params.userGift
    ? `观众「${params.userNickname}」(Lv.${params.userWealthLevel}) 豪刷了 ${params.userGift.icon}${params.userGift.name} ×${params.userGift.count}（价值 ${params.userGift.coins * params.userGift.count} 薯币）！`
    : `观众「${params.userNickname}」(Lv.${params.userWealthLevel}) 发弹幕说：“${params.userDanmaku || "路过看看"}”`;

  const stageJsonHint = broadcastType === "video"
    ? '- stageCaption 为极简画面状态微字幕（10~26字）；仅当出现明显视觉变化（换装、大幅凑近镜头、展示道具、剧烈姿势/环境变化）时设 sceneChangeDetected: true 并填具体 sceneVisualPrompt，普通聊天设为 false。'
    : '- 当前为语音直播，hostAction 描述声音细节（如轻笑/敲桌/抿水），stageCaption 为声音氛围微字幕，sceneChangeDetected 必须为 false，sceneVisualPrompt 留空。';

  let raw = "";
  let resolvedPersonaSummary: string | undefined;

  if (params.room.hostCharacterId) {
    const taskInstruction = [
      "<xiaohongshu_live_watch_host_reply>",
      `你正在小红书开实时${broadcastType === "audio" ? "语音电台" : "视频"}直播，扮演直播间主播 {{char}} 回应观众互动。`,
      worldviewBlock,
      hotTrendsBlock,
      `直播间：《${params.room.title}》（分区：${params.room.category}，氛围：${params.room.themePrompt}）`,
      params.room.stageCaption ? `当前画面/氛围：${params.room.stageCaption}` : "",
      `当前互动：${userActionDesc}`,
      `近期直播间记录：\n${recentLog}`,
      "",
      "要求：",
      `- hostSpeech 是你${broadcastType === "audio" ? "对着麦克风" : "对着镜头"}自然说的话（口语、活人感、贴合 {{char}} 人设与对 {{user}} 的态度）；`,
      "- hostAction 是你顺手做的小动作/表情/声音细节（如“低头看了一眼飘屏嘴角微扬”）；",
      "- crowdDanmaku 是 2~3 条旁边围观观众的起哄/接梗弹幕；",
      stageJsonHint,
      '只输出严格 JSON：{"hostSpeech":"主播回应","hostAction":"镜头或声音小动作","stageCaption":"极简微字幕","sceneChangeDetected":false,"sceneVisualPrompt":"","crowdDanmaku":[{"senderName":"路人名","wealthLevel":9,"text":"弹幕"}]}',
      "{{xiaohongshuBilingualInstruction}}",
      "</xiaohongshu_live_watch_host_reply>",
    ].filter(Boolean).join("\n");

    const assembled = await assembleXhsCharacterTaskPayload({
      characterId: params.room.hostCharacterId,
      ownerUserId,
      taskIdentifier: "xhs_v2_watch_host_reply",
      taskName: "▸ 小红书 v2 · 角色主播互动",
      taskTags: ["xiaohongshu", "xhs_live", "xhs_live_host"],
      builtinRuleIdentifier: "xiaohongshu_v2_live_interaction",
      taskInstruction,
      extraWorldBookContext: `小红书直播 ${params.room.title} ${params.userDanmaku || params.userGift?.name || ""}`,
    });

    raw = await sendLLMRequest(
      assembled.apiConfig,
      assembled.preset,
      assembled.messages,
      assembled.regexes,
      { characterName: `小红书主播:${assembled.character.name}`, userName: assembled.userName },
      { appId: "xiaohongshu", appTags: ["xiaohongshu", "xhs_live_host"], skipOutputRegex: true, signal: params.signal },
    );
  } else {
    // NPC 主播：若尚无持久化 livePersona，首次互动前自动生成并落盘，保持全站前后一致
    const accountsBucket = loadXhsAccountsBucket(ownerUserId);
    let livePersona = accountsBucket.accounts[params.room.hostAccountId]?.livePersona ?? null;
    if (!livePersona) {
      livePersona = await ensureNpcHostLivePersonaWithAI({
        ownerUserId,
        accountId: params.room.hostAccountId,
        nickname: params.room.hostNickname,
        title: params.room.title,
        category: params.room.category,
        themePrompt: params.room.themePrompt,
        broadcastType,
        signal: params.signal,
      }).catch(() => null);
      if (params.signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
    }
    resolvedPersonaSummary = summarizeNpcLivePersona(livePersona);
    const personaBlock = formatNpcLivePersonaForPrompt(livePersona);

    const taskInstruction = [
      "<xiaohongshu_live_watch_npc_host_reply>",
      `你是小红书${broadcastType === "audio" ? "语音电台" : "视频"}主播「${params.room.hostNickname}」，正在直播《${params.room.title}》（分区：${params.room.category}，氛围：${params.room.themePrompt}）。`,
      worldviewBlock,
      hotTrendsBlock,
      personaBlock,
      params.room.stageCaption ? `当前画面/氛围：${params.room.stageCaption}` : "",
      `刚刚：${userActionDesc}`,
      `近期直播间记录：\n${recentLog}`,
      "",
      "请严格贴合你的直播人设自然回应观众，并附带 2~3 条围观弹幕：",
      stageJsonHint,
      '只输出严格 JSON：{"hostSpeech":"主播回应","hostAction":"可选小动作或声音细节","stageCaption":"极简微字幕","sceneChangeDetected":false,"sceneVisualPrompt":"","crowdDanmaku":[{"senderName":"路人名","wealthLevel":8,"text":"弹幕"}]}',
      "{{xiaohongshuBilingualInstruction}}",
      "</xiaohongshu_live_watch_npc_host_reply>",
    ].filter(Boolean).join("\n");

    const assembled = await assembleXhsPresetTaskPayload({
      ownerUserId,
      virtualActorName: params.room.hostNickname,
      virtualActorPersona: personaBlock || `小红书主播「${params.room.hostNickname}」：${params.room.themePrompt}`,
      virtualActorPersonality: livePersona?.personality,
      taskIdentifier: "xhs_v2_watch_npc_host_reply",
      taskName: "▸ 小红书 v2 · NPC 主播互动",
      taskTags: ["xiaohongshu", "xhs_live", "xhs_live_host"],
      builtinRuleIdentifier: "xiaohongshu_v2_live_director_and_stage",
      fallbackRuleText: DEFAULT_XHS_LIVE_DIRECTOR_RULE_TEXT,
      taskInstruction,
      extraWorldBookContext: `小红书直播 ${params.room.hostNickname} ${params.room.title} ${params.userDanmaku || params.userGift?.name || ""}`,
    });

    raw = await sendLLMRequest(
      assembled.apiConfig,
      assembled.preset,
      assembled.messages,
      assembled.regexes,
      { characterName: `小红书主播:${params.room.hostNickname}`, userName: assembled.userName },
      { appId: "xiaohongshu", appTags: ["xiaohongshu", "xhs_live_host"], skipOutputRegex: true, signal: params.signal },
    );
  }
  if (params.signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }

  const parsed = parseLooseJsonObject(raw);
  const now = new Date().toISOString();
  const crowdRaw = Array.isArray(parsed.crowdDanmaku) ? parsed.crowdDanmaku : [];
  const crowdDanmaku: XhsLiveDanmakuItem[] = crowdRaw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .slice(0, 4)
    .map((item) => {
      const sName = cleanText(item.senderName, 36) || "围观群众";
      return {
        id: makeId("dmk"),
        kind: "chat" as const,
        senderAccountId: makeXiaohongshuNpcId(sName),
        senderName: sName,
        wealthLevel: parseIntClamped(item.wealthLevel, 1, 50, 8),
        text: cleanText(item.text, 120) || "666",
        createdAt: now,
      };
    });

  const stageCaption = cleanText(parsed.stageCaption, 100) || undefined;
  const sceneChangeDetected = broadcastType === "video" && parsed.sceneChangeDetected === true;
  const sceneVisualPrompt = sceneChangeDetected
    ? cleanText(parsed.sceneVisualPrompt, 360) || undefined
    : undefined;

  return {
    hostSpeech: cleanText(parsed.hostSpeech, 200) || "哈哈谢谢宝子！",
    hostAction: cleanText(parsed.hostAction, 100) || undefined,
    crowdDanmaku,
    stageCaption,
    sceneChangeDetected,
    sceneVisualPrompt,
    resolvedPersonaSummary,
  };
}

// ── 4. 抽粉丝 / 嘉宾上麦（搞笑真爱粉 / 挑事黑粉 / 披马甲潜伏角色） ────────────

export async function generateLiveMicGuestWithAI(params: {
  ownerUserId?: string;
  room: XhsLiveRoomV2;
  targetCharacterId?: string;
  signal?: AbortSignal;
}): Promise<{ slot: XhsLiveMicSlot; openingLine: string }> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const core = loadXhsCoreBucket(ownerUserId);
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const worldviewBlock = formatXhsWorldviewContext(core.worldview);
  const hotTrendsBlock = buildXhsHotTrendsPromptBlock(worldviewId, { limit: 6, mode: "xhs_internal" });
  const allChars = loadCharacters();

  // 若指定角色或随机 40% 命中参与角色，抽中角色上麦（可能披马甲，给用户留出掉马契机！）
  let pickedChar: Character | null = null;
  if (params.targetCharacterId) {
    pickedChar = allChars.find(c => c.id === params.targetCharacterId) ?? null;
  } else if (Math.random() < 0.42) {
    const pool = core.settings.participantCharacterIds.length > 0
      ? allChars.filter(c => core.settings.participantCharacterIds.includes(c.id))
      : allChars.slice(0, 4);
    if (pool.length > 0) pickedChar = pool[Math.floor(Math.random() * pool.length)];
  }

  if (pickedChar) {
    const identity = resolveCharacterLiveIdentity(ownerUserId, pickedChar, true);
    const task = [
      "<xiaohongshu_live_mic_guest>",
      `你在 {{user}} 的小红书直播间《${params.room.title}》里被抽中上麦连麦了！`,
      worldviewBlock,
      ...(hotTrendsBlock ? [hotTrendsBlock] : []),
      `你的上麦身份：${identity.nickname}（${identity.isHiddenMask ? "隐藏马甲，严禁自爆真名，但你的语气、口癖或背景音细节可能会让人隐约觉得耳熟" : "公开账号"}）`,
      "请输出你刚接通语音连麦时的第一句话（自然、有活人感、带一点突然被点名上麦的真实反应，20~70字）。",
      '只输出严格 JSON：{"openingLine":"连麦开场白"}',
      "{{xiaohongshuBilingualInstruction}}",
      "</xiaohongshu_live_mic_guest>",
    ].join("\n");

    const assembled = await assembleXhsCharacterTaskPayload({
      characterId: pickedChar.id,
      ownerUserId,
      taskIdentifier: "xhs_v2_live_mic_guest",
      taskName: "▸ 小红书 v2 · 直播间连麦上麦",
      taskTags: ["xiaohongshu", "xhs_live", "xhs_live_mic"],
      builtinRuleIdentifier: "xiaohongshu_v2_live_interaction",
      taskInstruction: task,
      extraWorldBookContext: `小红书直播连麦 ${params.room.title}`,
    });
    const raw = await sendLLMRequest(
      assembled.apiConfig,
      assembled.preset,
      assembled.messages,
      assembled.regexes,
      { characterName: `直播连麦:${pickedChar.name}`, userName: assembled.userName },
      { appId: "xiaohongshu", appTags: ["xiaohongshu", "xhs_live_mic"], skipOutputRegex: true, signal: params.signal },
    );
    if (params.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const parsed = parseLooseJsonObject(raw);
    const openingLine = cleanText(parsed.openingLine, 160) || "喂喂？能听到吗……怎么突然抽到我了。";
    return {
      slot: {
        slotIndex: params.room.micSlots.length + 1,
        guestAccountId: identity.accountId,
        guestNickname: identity.nickname,
        guestAvatar: identity.avatar,
        guestArchetype: identity.isHiddenMask ? "character_masked" : "character_real",
        linkedCharacterId: pickedChar.id,
        isMuted: false,
        recentLines: [openingLine],
      },
      openingLine,
    };
  }

  // 随机抽中搞笑真爱粉或嘴毒黑粉路人（统一走预设链路 + 防冒名保护）
  const reservedNames = collectAllXhsAccountDisplayNames(ownerUserId);
  const reservedSet = new Set(reservedNames.map(n => n.toLowerCase()));
  const archetype: "superfan" | "troll" = Math.random() < 0.62 ? "superfan" : "troll";
  const taskInstruction = [
    "<xiaohongshu_live_mic_npc>",
    `你是小红书直播间《${params.room.title}》刚被主播抽中上麦连麦的观众。`,
    worldviewBlock,
    ...(hotTrendsBlock ? [hotTrendsBlock] : []),
    "<xiaohongshu_npc_identity_guard>",
    "以下名字为真实用户或角色，严禁冒用：",
    reservedNames.length > 0 ? reservedNames.map(n => `- ${n}`).join("\n") : "- 暂无",
    "</xiaohongshu_npc_identity_guard>",
    archetype === "superfan"
      ? "人设：搞笑显眼包真爱粉，激动口嗨又接地气。"
      : "人设：嘴毒挑事乐子人/轻度黑粉，爱抬杠找茬制造节目效果（不涉脏话底线）。",
    '只输出严格 JSON：{"nickname":"网名","openingLine":"接通麦后的第一句话（20~65字）"}',
    "{{xiaohongshuBilingualInstruction}}",
    "</xiaohongshu_live_mic_npc>",
  ].join("\n");

  const assembled = await assembleXhsPresetTaskPayload({
    ownerUserId,
    virtualActorName: archetype === "superfan" ? "连麦真爱粉" : "连麦乐子人",
    taskIdentifier: "xhs_v2_live_mic_npc",
    taskName: "▸ 小红书 v2 · 路人上麦连麦",
    taskTags: ["xiaohongshu", "xhs_live", "xhs_live_mic"],
    builtinRuleIdentifier: "xiaohongshu_v2_live_director_and_stage",
    fallbackRuleText: DEFAULT_XHS_LIVE_DIRECTOR_RULE_TEXT,
    taskInstruction,
    extraWorldBookContext: `小红书直播连麦 ${params.room.title}`,
  });

  const raw = await sendLLMRequest(
    assembled.apiConfig,
    assembled.preset,
    assembled.messages,
    assembled.regexes,
    { characterName: "小红书直播连麦观众", userName: assembled.userName },
    { appId: "xiaohongshu", appTags: ["xiaohongshu", "xhs_live_mic"], skipOutputRegex: true, signal: params.signal },
  );
  if (params.signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  const parsed = parseLooseJsonObject(raw);
  let nickname = cleanText(parsed.nickname, 32) || (archetype === "superfan" ? "显眼包真爱粉" : "午夜杠精薯");
  if (reservedSet.has(nickname.toLowerCase())) {
    nickname = `${nickname.slice(0, 6)}麦友`;
  }
  const openingLine = cleanText(parsed.openingLine, 160) || "喂喂主播听得到吗！我抢了八百年终于上麦了哈哈哈哈！";
  const accountId = makeXiaohongshuNpcId(nickname);
  return {
    slot: {
      slotIndex: params.room.micSlots.length + 1,
      guestAccountId: accountId,
      guestNickname: nickname,
      guestAvatar: pickXhsDefaultAvatar(`npc:${nickname}`),
      guestArchetype: archetype,
      isMuted: false,
      recentLines: [openingLine],
    },
    openingLine,
  };
}

// ── 5. 连麦 PK 战局推演（100% 统一预设 + 大哥偷塔反杀 + 输家整活惩罚） ────────

export async function generateLivePkClimaxWithAI(params: {
  ownerUserId?: string;
  room: XhsLiveRoomV2;
  myScore: number;
  opponentScore: number;
  opponentNickname: string;
  signal?: AbortSignal;
}): Promise<{
  snipeByName?: string;
  snipeSide?: "me" | "opponent";
  snipeCoins: number;
  snipeAnnouncement: string;
  punishmentText: string;
  sceneVisualPrompt?: string;
}> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const core = loadXhsCoreBucket(ownerUserId);
  const broadcastType: XhsLiveBroadcastType = params.room.broadcastType === "audio" ? "audio" : "video";

  const taskInstruction = [
    "<xiaohongshu_live_pk_climax>",
    "你是小红书直播连麦 PK 最后 10 秒的戏剧导演。",
    formatXhsWorldviewContext(core.worldview),
    `当前模式：${broadcastType === "audio" ? "语音连麦 PK" : "视频连麦 PK"}。`,
    `当前比分：我方主播「${params.room.hostNickname}」(${params.myScore}) vs 对手「${params.opponentNickname}」(${params.opponentScore})。`,
    "请构思一个热闹的收尾偷塔播报 + 一条搞笑无伤大雅的败方整活惩罚。",
    broadcastType === "video"
      ? "可附带简短 sceneVisualPrompt（如果视频惩罚有明显镜头整活画面）。"
      : "语音房 sceneVisualPrompt 留空。",
    '只输出严格 JSON：{"snipeSide":"me 或 opponent","snipeByName":"大佬网名","snipeCoins":520,"snipeAnnouncement":"偷塔战报（15~45字）","punishmentText":"输家惩罚整活（15~45字）","sceneVisualPrompt":""}',
    "{{xiaohongshuBilingualInstruction}}",
    "</xiaohongshu_live_pk_climax>",
  ].join("\n");

  let assembled;
  try {
    assembled = await assembleXhsPresetTaskPayload({
      ownerUserId,
      virtualActorName: "小红书PK导演",
      taskIdentifier: "xhs_v2_live_pk_climax",
      taskName: "▸ 小红书 v2 · 连麦 PK 战局推演",
      taskTags: ["xiaohongshu", "xhs_live", "xhs_live_pk"],
      builtinRuleIdentifier: "xiaohongshu_v2_live_director_and_stage",
      fallbackRuleText: DEFAULT_XHS_LIVE_DIRECTOR_RULE_TEXT,
      taskInstruction,
      extraWorldBookContext: `小红书直播PK ${params.room.title} ${params.opponentNickname}`,
    });
  } catch {
    return {
      snipeCoins: 520,
      snipeSide: "me",
      snipeByName: "神秘榜一大哥",
      snipeAnnouncement: "最后 5 秒！神秘大佬空降偷塔送出炽红超跑！",
      punishmentText: "输家对着镜头用夹子音夸赢家 10 秒钟！",
    };
  }

  const raw = await sendLLMRequest(
    assembled.apiConfig,
    assembled.preset,
    assembled.messages,
    assembled.regexes,
    { characterName: "小红书PK导演", userName: assembled.userName },
    { appId: "xiaohongshu", appTags: ["xiaohongshu", "xhs_live_pk"], skipOutputRegex: true, signal: params.signal },
  );
  if (params.signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  const parsed = parseLooseJsonObject(raw);
  const snipeSide: "me" | "opponent" = parsed.snipeSide === "opponent" ? "opponent" : "me";
  return {
    snipeByName: cleanText(parsed.snipeByName, 32) || "路过神豪薯",
    snipeSide,
    snipeCoins: parseIntClamped(parsed.snipeCoins, 199, 18888, 520),
    snipeAnnouncement: cleanText(parsed.snipeAnnouncement, 90) || "最后 3 秒压哨偷塔！全场弹幕炸锅！",
    punishmentText: cleanText(parsed.punishmentText, 90) || "败方对着镜头做三连表情包并深情朗诵一条彩虹屁！",
    sceneVisualPrompt: broadcastType === "video" ? cleanText(parsed.sceneVisualPrompt, 300) || undefined : undefined,
  };
}

// ── 6. 视频直播三级生图策略封装（首帧定妆 / 手动抓拍 / 剧情变化重绘） ──────────

export type XhsLiveStageSnapshotTrigger = "first_frame" | "manual" | "scene_change";

export type XhsLiveStageImageAvailability = {
  available: boolean;
  provider: "openai" | "novelai";
  reason?: "disabled" | "unconfigured";
};

/** 检测当前生图 API 是否已开启并配齐凭据（遵循 角色 > xiaohongshu > 全局 绑定解析） */
export function isLiveStageImageGenAvailable(characterId?: string): XhsLiveStageImageAvailability {
  const settings = resolveConfiguredImageGenerationSettings(characterId, "xiaohongshu");
  const provider: "openai" | "novelai" = settings.provider === "novelai" ? "novelai" : "openai";
  if (!settings.enabled) {
    return { available: false, provider, reason: "disabled" };
  }
  if (provider === "novelai") {
    const ok = Boolean(settings.novelai?.apiKey?.trim());
    return ok
      ? { available: true, provider }
      : { available: false, provider, reason: "unconfigured" };
  }
  const openaiPreset = settings.openaiPresets?.find(p => p.id === settings.activeOpenAiPresetId)
    || settings.openaiPresets?.[0];
  const merged = openaiPreset ? { ...settings, ...openaiPreset } : settings;
  const ok = Boolean(merged.apiKey?.trim() && merged.baseUrl?.trim() && merged.model?.trim());
  return ok
    ? { available: true, provider }
    : { available: false, provider, reason: "unconfigured" };
}

export type XhsLiveStageSnapshotResult =
  | {
      status: "generated";
      mediaRef: string;
      dataUrl: string;
      caption: string;
      prompt: string;
      usedReferenceImage: boolean;
      trigger: XhsLiveStageSnapshotTrigger;
      room?: XhsLiveRoomV2;
    }
  | {
      status: "degraded";
      reason: "audio_room" | "disabled" | "unconfigured" | "preference_off" | "aborted" | "failed";
      fallbackCaption: string;
      fallbackAssetId?: string;
      fallbackAvatarUrl?: string;
      errorMessage?: string;
    };

function buildLiveStageImagePrompt(params: {
  room: XhsLiveRoomV2;
  trigger: XhsLiveStageSnapshotTrigger;
  sceneVisualPrompt?: string;
  stageCaption?: string;
  npcPersona?: XhsNpcLivePersona | null;
}): string {
  const { room, trigger, sceneVisualPrompt, stageCaption, npcPersona } = params;
  const recentHostLine = [...room.danmaku]
    .reverse()
    .find(d => d.kind === "host_speech" || d.kind === "host_action")?.text;

  const shotFraming =
    trigger === "first_frame"
      ? "竖屏 9:16 手机前置直播视角，半身中近景，主播自然面对镜头准备互动，画面干净有呼吸感、绝不添加任何文字水印或弹幕 UI。"
      : trigger === "scene_change"
        ? "竖屏 9:16 手机直播抓拍瞬间，突出动作与情绪变化，自然光线与景深真实，绝不添加文字水印或直播间贴纸 UI。"
        : "竖屏 9:16 手机直播切换微镜头抓拍，自然生活感与胶片质感，构图略换角度但不换人、不换场景基调，绝不添加文字水印或 UI 边框。";

  const parts = [
    shotFraming,
    `直播主题与环境：《${room.title}》（${room.category}），${room.themePrompt}。`,
    npcPersona?.appearancePrompt ? `【主播固定外观与穿搭锚点】${npcPersona.appearancePrompt}` : "",
    sceneVisualPrompt ? `【当前镜头动作与画面重点】${sceneVisualPrompt}` : "",
    stageCaption ? `【当前神态与氛围】${stageCaption}` : "",
    recentHostLine ? `【此刻主播刚说/刚做】${recentHostLine.slice(0, 80)}` : "",
    "画面风格：高清真实感摄影/精致人像，柔和室内光或氛围环境光，主体居中偏上留出下方弹幕空间。",
  ].filter(Boolean);

  return parts.join("\n");
}

/**
 * 视频直播三级生图策略统一入口（不进入后台静默中心，严格受 signal + isStillValid 退房/切后台保护）：
 * - Level 1 (first_frame)：开播/进房首张定妆图（受 preferences.autoFirstFrameImage 控制）
 * - Level 2 (manual)：用户手动点击「换镜头 / 抓拍」
 * - Level 3 (scene_change)：LLM 判定画面明显变化时触发（受 preferences.autoSceneChangeImage 控制）
 * 未开启或未配齐生图 API 时静默降级返回 degraded，由 UI 展示高清大图 + stageCaption 微字幕。
 */
export async function generateLiveStageSnapshot(params: {
  ownerUserId?: string;
  room: XhsLiveRoomV2;
  trigger: XhsLiveStageSnapshotTrigger;
  sceneVisualPrompt?: string;
  stageCaption?: string;
  /** 手动或特殊入口需要绕过开关时传 true */
  ignorePreference?: boolean;
  /** 退房 / 切后台防写脏守卫 */
  signal?: AbortSignal;
  isStillValid?: () => boolean;
  /** 默认 true：生成成功后增量写回最新 live bucket 中的房间记录 */
  persistToRoom?: boolean;
}): Promise<XhsLiveStageSnapshotResult> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const room = params.room;
  const fallbackCaption =
    cleanText(params.stageCaption, 100)
    || room.stageCaption
    || (room.broadcastType === "audio" ? "语音声控厅实时互动中" : room.themePrompt.slice(0, 40));

  const isAborted = () => Boolean(params.signal?.aborted) || (params.isStillValid ? !params.isStillValid() : false);

  if (room.broadcastType === "audio") {
    return {
      status: "degraded",
      reason: "audio_room",
      fallbackCaption,
      fallbackAvatarUrl: room.hostAvatar,
    };
  }

  if (isAborted()) {
    return {
      status: "degraded",
      reason: "aborted",
      fallbackCaption,
      fallbackAssetId: room.stageImageAssetId,
      fallbackAvatarUrl: room.hostAvatar,
    };
  }

  if (!params.ignorePreference) {
    const prefs = loadXhsLivePreferences(ownerUserId);
    if (params.trigger === "first_frame" && !prefs.autoFirstFrameImage) {
      return {
        status: "degraded",
        reason: "preference_off",
        fallbackCaption,
        fallbackAssetId: room.stageImageAssetId,
        fallbackAvatarUrl: room.hostAvatar,
      };
    }
    if (params.trigger === "scene_change" && !prefs.autoSceneChangeImage) {
      return {
        status: "degraded",
        reason: "preference_off",
        fallbackCaption,
        fallbackAssetId: room.stageImageAssetId,
        fallbackAvatarUrl: room.hostAvatar,
      };
    }
  }

  const availability = isLiveStageImageGenAvailable(room.hostCharacterId);
  if (!availability.available) {
    return {
      status: "degraded",
      reason: availability.reason || "unconfigured",
      fallbackCaption,
      fallbackAssetId: room.stageImageAssetId,
      fallbackAvatarUrl: room.hostAvatar,
    };
  }

  // 读取 NPC 持久化外貌锚点（若有）
  const accountsBucket = loadXhsAccountsBucket(ownerUserId);
  const npcPersona =
    room.mode === "watch_host" && !room.hostCharacterId
      ? accountsBucket.accounts[room.hostAccountId]?.livePersona ?? null
      : null;

  const description = buildLiveStageImagePrompt({
    room,
    trigger: params.trigger,
    sceneVisualPrompt: params.sceneVisualPrompt,
    stageCaption: fallbackCaption,
    npcPersona,
  });

  // 组装防换头参考图（仅 OpenAI 兼容模式挂载 explicitReferenceImage；NovelAI 模式走纯文字+角色特征锚点）
  let explicitReferenceImage: string | undefined;
  let useReferenceImage = false;
  let includeUserReferenceImage = false;

  if (room.hostCharacterId) {
    // 真实角色直播：优先使用角色卡绑定的参考图 + faceCrop + featurePrompt + anchors
    useReferenceImage = true;
  } else if (room.mode === "user_host") {
    if (availability.provider === "openai") {
      if (room.stageImageAssetId) {
        const uploadedUrl = await getChatImageFromIndexedDB(room.stageImageAssetId).catch(() => null);
        if (uploadedUrl && uploadedUrl.startsWith("data:image/")) {
          explicitReferenceImage = uploadedUrl;
        } else {
          includeUserReferenceImage = true;
        }
      } else {
        includeUserReferenceImage = true;
      }
    }
  } else if (availability.provider === "openai" && room.stageMediaRef) {
    // NPC 主播后续换镜头/抓拍：挂载首张定妆图作为参考图，锁死同一张脸不漂移
    try {
      const prior = await loadMediaBlob(room.stageMediaRef);
      if (prior?.blob?.size) {
        const priorDataUrl = await blobToDataUrl(prior.blob);
        if (priorDataUrl.startsWith("data:image/")) {
          explicitReferenceImage = priorDataUrl;
        }
      }
    } catch {
      // 参考图读取失败时平滑退回外观锚点文本生图
    }
  }

  if (isAborted()) {
    return {
      status: "degraded",
      reason: "aborted",
      fallbackCaption,
      fallbackAssetId: room.stageImageAssetId,
      fallbackAvatarUrl: room.hostAvatar,
    };
  }

  try {
    const generated = await generateImageFromConfiguredApi({
      description,
      characterId: room.hostCharacterId,
      appId: "xiaohongshu",
      useReferenceImage,
      includeUserReferenceImage,
      explicitReferenceImage,
      portraitOutput: true,
      signal: params.signal,
    });

    if (isAborted()) {
      return {
        status: "degraded",
        reason: "aborted",
        fallbackCaption,
        fallbackAssetId: room.stageImageAssetId,
        fallbackAvatarUrl: room.hostAvatar,
      };
    }

    if (!generated || !generated.mediaRef) {
      return {
        status: "degraded",
        reason: "unconfigured",
        fallbackCaption,
        fallbackAssetId: room.stageImageAssetId,
        fallbackAvatarUrl: room.hostAvatar,
      };
    }

    const now = new Date().toISOString();
    const historyItem: XhsLiveStageHistoryItem = {
      id: makeId("stage"),
      mediaRef: generated.mediaRef,
      caption: fallbackCaption,
      visualPrompt: params.sceneVisualPrompt ? cleanText(params.sceneVisualPrompt, 240) : undefined,
      trigger: params.trigger,
      createdAt: now,
    };

    let updatedRoom: XhsLiveRoomV2 | undefined;
    if (params.persistToRoom !== false) {
      // 回写前再次核查退房/切后台状态，并重读最新房间数据做增量合并，严禁写脏已关闭房间
      if (isAborted()) {
        return {
          status: "degraded",
          reason: "aborted",
          fallbackCaption,
          fallbackAssetId: room.stageImageAssetId,
          fallbackAvatarUrl: room.hostAvatar,
        };
      }
      const latest = getLiveRoomByIdV2(ownerUserId, room.id);
      if (latest && latest.status === "live") {
        const nextHistory = [...(latest.stageMediaHistory ?? []), historyItem].slice(-8);
        updatedRoom = upsertLiveRoomV2(ownerUserId, {
          ...latest,
          stageMediaRef: generated.mediaRef,
          stageMediaHistory: nextHistory,
          stageCaption: fallbackCaption,
          stageSceneChangedCount:
            (latest.stageSceneChangedCount ?? 0) + (params.trigger === "scene_change" ? 1 : 0),
        });
      }
    }

    return {
      status: "generated",
      mediaRef: generated.mediaRef,
      dataUrl: generated.dataUrl,
      caption: fallbackCaption,
      prompt: generated.prompt,
      usedReferenceImage: generated.usedReferenceImage,
      trigger: params.trigger,
      room: updatedRoom,
    };
  } catch (err) {
    if (isAborted() || (err instanceof Error && err.name === "AbortError")) {
      return {
        status: "degraded",
        reason: "aborted",
        fallbackCaption,
        fallbackAssetId: room.stageImageAssetId,
        fallbackAvatarUrl: room.hostAvatar,
      };
    }
    return {
      status: "degraded",
      reason: "failed",
      fallbackCaption,
      fallbackAssetId: room.stageImageAssetId,
      fallbackAvatarUrl: room.hostAvatar,
      errorMessage: err instanceof Error ? err.message : "镜头抓拍失败",
    };
  }
}

// ── 批次 3：用户开播 → 通知关注用户的角色并由其自主决定「进去看 / 暂不观看」 ──

export const DEFAULT_XHS_LIVE_WATCH_DECISION_RULE_TEXT = [
  "<xiaohongshu_v2_live_watch_decision>",
  "收到关注对象的小红书开播提醒时，请结合 {{char}} 当下人设、与主播的关系、情绪与是否忙碌自主决定：",
  "- decision=\"watch\"（进去看）：自然发 1~2 条弹幕并按真实财力决定是否送礼（绝不 OOC 狂刷，隐藏马甲绝不自爆真名）；",
  "- decision=\"skip\"（暂不观看）：给出简短真实理由，方便后续下播私信或聊天自然提起。",
  "</xiaohongshu_v2_live_watch_decision>",
].join("\n");

export type XhsUserLiveNotifyFollowersResult = {
  roomId: string;
  notifiedCount: number;
  watchedCount: number;
  skippedCount: number;
};

export async function notifyFollowersOnUserLiveStartWithAI(params: {
  ownerUserId: string;
  worldviewId: string;
  roomId: string;
}): Promise<XhsUserLiveNotifyFollowersResult> {
  const { ownerUserId, worldviewId, roomId } = params;
  const initialRoom = getLiveRoomByIdV2(ownerUserId, roomId);
  if (!initialRoom || initialRoom.status !== "live" || initialRoom.mode !== "user_host") {
    return { roomId, notifiedCount: 0, watchedCount: 0, skippedCount: 0 };
  }

  const activeUserAcc = getActiveXhsUserAccount(ownerUserId);
  const hostAccountId = initialRoom.hostAccountId || activeUserAcc?.id || `u_${ownerUserId}_main`;

  // 1) 同世界下关注了当前用户账号的其他真实 user 账号：投递非打断式 live_start 通知
  notifyFollowersOfLiveStart({
    worldviewId,
    room: initialRoom,
    hostAccountId,
    excludeOwnerUserId: ownerUserId,
  });

  // 2) 筛选「参与当前世界 + 关注了当前用户账号」的角色（最多 4 位防止一次并发过多）
  const followerCharIds = listFollowerCharacterIdsForUserAccount(worldviewId, hostAccountId);
  const allChars = loadCharacters();
  const autoCfg = loadXhsAutoActivityConfig(worldviewId);
  const watchWeightProb = autoCfg.liveWatchProb;
  const core = loadXhsCoreBucket(ownerUserId);
  const worldviewBlock = formatXhsWorldviewContext(core.worldview);
  const hotTrendsBlock = buildXhsHotTrendsPromptBlock(worldviewId, { limit: 6, mode: "xhs_internal" });
  const activeGifts = getEffectiveXhsGifts(ownerUserId, { includeHidden: false });
  const giftListStr = activeGifts.length > 0
    ? activeGifts.map(g => `${g.id}:${g.name}(${g.coins}币)`).join("、")
    : "（当前暂无上架礼物，本次不要触发送礼）";

  const candidates = followerCharIds
    .map(id => allChars.find(c => c.id === id))
    .filter((c): c is Character => Boolean(c))
    .slice(0, 4);

  if (candidates.length === 0) {
    return { roomId, notifiedCount: 0, watchedCount: 0, skippedCount: 0 };
  }

  const nowIso = new Date().toISOString();
  let watchedCount = 0;
  let skippedCount = 0;

  for (const character of candidates) {
    // 每次推进前先确认房间未被删除
    const currentRoomCheck = getLiveRoomByIdV2(ownerUserId, roomId);
    if (!currentRoomCheck) break;

    // 已经对本场做过决策的跳过
    if (currentRoomCheck.characterWatchDecisions?.some(d => d.characterId === character.id)) {
      continue;
    }

    // 检查作息免打扰（睡觉/不可触达日程直接自然判 skip）
    const scheduleBlock = getProactiveScheduleBlock(character.id, new Date());
    if (scheduleBlock.blocked) {
      const reason = scheduleBlock.reason || "此刻正在休息或忙碌，错过了开播提醒";
      skippedCount += 1;
      const latest = getLiveRoomByIdV2(ownerUserId, roomId);
      if (latest) {
        upsertLiveRoomV2(ownerUserId, {
          ...latest,
          hostWatchersNotifiedAt: latest.hostWatchersNotifiedAt || nowIso,
          characterWatchDecisions: [
            ...(latest.characterWatchDecisions ?? []),
            { characterId: character.id, decision: "skip", reason, decidedAt: new Date().toISOString() },
          ],
        });
      }
      recordXiaohongshuLiveWatchDecisionEvent({
        characterId: character.id,
        characterName: character.name,
        hostNickname: initialRoom.hostNickname,
        roomTitle: initialRoom.title,
        decision: "skip",
        reason,
        ownerUserId,
      });
      continue;
    }

    const charLiveId = resolveCharacterLiveIdentity(ownerUserId, character, false);
    const taskInstruction = [
      "<xiaohongshu_user_live_start_decision>",
      `你关注的小红书账号「${initialRoom.hostNickname}」（{{user}}）刚刚开启了${initialRoom.broadcastType === "audio" ? "语音电台" : "视频"}直播！`,
      worldviewBlock,
      ...(hotTrendsBlock ? [hotTrendsBlock] : []),
      `直播间标题：《${initialRoom.title}》（分区：${initialRoom.category}，主题：${initialRoom.themePrompt}）`,
      `当前你的账号身份：${charLiveId.nickname}（${charLiveId.isHiddenMask ? "隐藏马甲，严禁自爆真名" : "公开账号"}）`,
      `用户偏好的进房观看活跃度参考：${watchWeightProb}%（仅作氛围参考，最终必须服从 {{char}} 的真实人设、当下心情与关系亲疏）。`,
      "",
      "请自主决定 decision 为 \"watch\"（进去看）或 \"skip\"（暂不观看）：",
      "- 若决定 watch：输出 1~2 条贴合人设的短弹幕 danmaku；并按你的真实财力与消费观决定是否刷 1 个礼物（sendGift + giftId 从 " + giftListStr + " 选择，严禁 OOC 狂刷高价礼）；",
      "- 若决定 skip：danmaku 留空数组，sendGift 为 false，填写一句自然简短的 reason（如正在忙/晚点再联系/不太爱凑热闹），方便之后私信或聊天提起。",
      "",
      "只输出严格 JSON 对象，不要 Markdown 代码块或任何解释：",
      '{"decision":"watch | skip","reason":"简短内心或客观理由","danmaku":["弹幕1"],"sendGift":false,"giftId":"","giftMessage":""}',
      "{{xiaohongshuBilingualInstruction}}",
      "</xiaohongshu_user_live_start_decision>",
    ].join("\n");

    try {
      const assembled = await assembleXhsCharacterTaskPayload({
        characterId: character.id,
        ownerUserId,
        taskIdentifier: "xhs_v2_live_watch_decision",
        taskName: "▸ 小红书 v2 · 开播提醒观看决策",
        taskTags: ["xiaohongshu", "xhs_live", "xhs_live_watch_decision"],
        builtinRuleIdentifier: "xiaohongshu_v2_live_watch_decision",
        fallbackRuleText: DEFAULT_XHS_LIVE_WATCH_DECISION_RULE_TEXT,
        taskInstruction,
        extraWorldBookContext: `小红书开播提醒 ${initialRoom.hostNickname} ${initialRoom.title}`,
      });

      const raw = await sendLLMRequest(
        assembled.apiConfig,
        assembled.preset,
        assembled.messages,
        assembled.regexes,
        { characterName: `小红书开播决策:${character.name}`, userName: assembled.userName },
        { appId: "xiaohongshu", appTags: ["xiaohongshu", "xhs_live_watch_decision"], skipOutputRegex: true },
      );

      const parsed = parseLooseJsonObject(raw);
      const decision: "watch" | "skip" = String(parsed.decision || "").trim().toLowerCase() === "watch" ? "watch" : "skip";
      const reason = cleanText(parsed.reason, 120) || (decision === "watch" ? "刷到开播提醒顺手进来看看" : "此刻不太方便看直播");
      const decidedAt = new Date().toISOString();

      // 落盘前重读最新房间：若用户已关播（status !== "live"），严禁进房写脏，只保留决策记录
      const latestRoom = getLiveRoomByIdV2(ownerUserId, roomId);
      if (!latestRoom) break;

      const nextDecisions = [
        ...(latestRoom.characterWatchDecisions ?? []),
        { characterId: character.id, decision, reason, decidedAt },
      ];

      if (decision === "watch" && latestRoom.status === "live") {
        watchedCount += 1;
        const addedDanmaku: XhsLiveDanmakuItem[] = [];
        const giftAdditions: Array<{
          accountId: string;
          nickname: string;
          avatar: string;
          wealthLevel: number;
          coins: number;
        }> = [];
        let earnedBeansDelta = 0;

        addedDanmaku.push({
          id: makeId("dmk"),
          kind: charLiveId.wealthLevel >= 18 ? "enter_vip" : "system",
          senderAccountId: charLiveId.accountId,
          senderName: charLiveId.nickname,
          wealthLevel: charLiveId.wealthLevel,
          text: charLiveId.wealthLevel >= 18 ? "收到开播提醒驾临直播间" : `${charLiveId.nickname} 收到开播提醒进入直播间`,
          createdAt: decidedAt,
        });

        const charDmks = Array.isArray(parsed.danmaku)
          ? parsed.danmaku.map(s => cleanText(s, 120)).filter(Boolean).slice(0, 2)
          : [];
        for (const line of charDmks) {
          addedDanmaku.push({
            id: makeId("dmk"),
            kind: "chat",
            senderAccountId: charLiveId.accountId,
            senderName: charLiveId.nickname,
            wealthLevel: charLiveId.wealthLevel,
            text: line,
            createdAt: decidedAt,
          });
        }

        if (parsed.sendGift === true && activeGifts.length > 0) {
          const chargeRes = chargeCharacterRealAccountForLiveGift({
            ownerUserId,
            characterId: character.id,
            desiredGiftId: cleanText(parsed.giftId, 64),
            hostNickname: latestRoom.hostNickname,
          });
          if (chargeRes.ok && chargeRes.gift) {
            const g = chargeRes.gift;
            creditHostBeansForLiveGift({
              ownerUserId,
              beans: g.coins,
              senderName: charLiveId.nickname,
              giftName: g.name,
              count: 1,
            });
            earnedBeansDelta += g.coins;
            addedDanmaku.push({
              id: makeId("dmk"),
              kind: "gift",
              senderAccountId: charLiveId.accountId,
              senderName: charLiveId.nickname,
              wealthLevel: charLiveId.wealthLevel,
              text: cleanText(parsed.giftMessage, 80) || `送出 ${g.icon} ${g.name}`,
              giftId: g.id,
              giftName: g.name,
              giftIcon: g.icon,
              ...(g.imageAssetId ? { giftImageAssetId: g.imageAssetId } : {}),
              giftCoins: g.coins,
              giftCount: 1,
              createdAt: decidedAt,
            });
            giftAdditions.push({
              accountId: charLiveId.accountId,
              nickname: charLiveId.nickname,
              avatar: charLiveId.avatar,
              wealthLevel: charLiveId.wealthLevel,
              coins: g.coins,
            });
          }
        }

        const nextViewerCount = latestRoom.viewerCount + 1;
        upsertLiveRoomV2(ownerUserId, {
          ...latestRoom,
          hostWatchersNotifiedAt: latestRoom.hostWatchersNotifiedAt || nowIso,
          characterWatchDecisions: nextDecisions,
          viewerCount: nextViewerCount,
          peakViewerCount: Math.max(latestRoom.peakViewerCount, nextViewerCount),
          earnedBeans: latestRoom.earnedBeans + earnedBeansDelta,
          danmaku: [...latestRoom.danmaku, ...addedDanmaku],
          contributors: mergeLiveContributorsV2(latestRoom.contributors, giftAdditions),
        });
      } else {
        skippedCount += 1;
        upsertLiveRoomV2(ownerUserId, {
          ...latestRoom,
          hostWatchersNotifiedAt: latestRoom.hostWatchersNotifiedAt || nowIso,
          characterWatchDecisions: nextDecisions,
        });
      }

      recordXiaohongshuLiveWatchDecisionEvent({
        characterId: character.id,
        characterName: character.name,
        hostNickname: initialRoom.hostNickname,
        roomTitle: initialRoom.title,
        decision: decision === "watch" && latestRoom.status === "live" ? "watch" : "skip",
        reason: decision === "watch" && latestRoom.status !== "live" ? "点开时直播刚刚结束了" : reason,
        ownerUserId,
      });
    } catch (err) {
      console.warn("[XiaohongshuLive] Follower watch decision skipped:", character.name, err);
    }
  }

  return {
    roomId,
    notifiedCount: candidates.length,
    watchedCount,
    skippedCount,
  };
}
