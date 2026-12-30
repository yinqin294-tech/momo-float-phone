// lib/xiaohongshu-live-engine.ts
// 小红书 Phase 4 实时直播 AI 导演引擎：
// 1. 实时直播广场生成（融合世界观 + 在线角色/NPC 主播）；
// 2. 批式导演弹幕生成（每轮产 8~14 条分层弹幕，前端拟真节拍器逐条播放，切后台自动停拉防烧 Token）；
// 3. 角色空降直播间 / 角色当主播 / 角色连麦 PK / 角色披马甲上麦 100% 走 assembleXhsCharacterTaskPayload（严禁升级 BUILTIN_PRESET_VERSION）；
// 4. 角色直播间打赏真实调用 chargeCharacterRealAccountForLiveGift() 扣减 char:<id> 真实资产。

import { jsonrepair } from "jsonrepair";
import { loadCharacters } from "./character-storage";
import type { Character } from "./character-types";
import { ChatEngineError, sendLLMRequest } from "./chat-engine";
import { loadApiConfigs, loadBindingConfig } from "./settings-storage";
import type { ApiConfig } from "./settings-types";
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
  assembleXhsCharacterTaskPayload,
  formatXhsWorldviewContext,
} from "./xiaohongshu-v2-engine";
import {
  collectAllXhsAccountDisplayNames,
  getCharacterXhsRosterEntry,
  isXhsAccountHiddenMask,
  loadXhsAccountsBucket,
  loadXhsCoreBucket,
  loadXhsLiveBucket,
  pickXhsDefaultAvatar,
  resolveCurrentXhsOwnerUserId,
  saveXhsLiveBucket,
} from "./xiaohongshu-v2-storage";
import type {
  XhsAccountProfile,
  XhsLiveDanmakuItem,
  XhsLiveMicSlot,
  XhsLiveRoomV2,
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

function resolveGlobalApiConfig(): ApiConfig | null {
  const configs = loadApiConfigs();
  const binding = loadBindingConfig();
  if (binding.globalDefaults.apiConfigId) {
    const bound = configs.find(c => c.id === binding.globalDefaults.apiConfigId);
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
    isHiddenMask: isXhsAccountHiddenMask(acc),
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

// ── 1. 生成实时直播广场列表（结合世界观 + 公开角色/NPC 主播） ────────────────

export async function generateLivePlazaRoomsWithAI(
  ownerUserId = resolveCurrentXhsOwnerUserId(),
): Promise<XhsLiveRoomV2[]> {
  const apiConfig = resolveGlobalApiConfig();
  if (!apiConfig) {
    throw new ChatEngineError("未配置可用 LLM API，请先前往「设置 → API 设置」配置。");
  }

  const core = loadXhsCoreBucket(ownerUserId);
  const accountsBucket = loadXhsAccountsBucket(ownerUserId);
  const worldviewBlock = formatXhsWorldviewContext(core.worldview);
  const allChars = loadCharacters();
  const reservedNames = collectAllXhsAccountDisplayNames(ownerUserId);
  const reservedSet = new Set(reservedNames.map(n => n.toLowerCase()));

  // 挑选最多 2 位已公开小红书大号的角色作为可能在线开播的主播（绝不把纯隐藏马甲角色当公开主播剧透）
  const publicCharCandidates = allChars
    .map(c => ({ char: c, roster: getCharacterXhsRosterEntry(ownerUserId, c.id, accountsBucket) }))
    .filter(item => Boolean(item.roster.publicAccount))
    .slice(0, 2);

  const charHintLines = publicCharCandidates.map(
    item => `- characterId: ${item.char.id}，公开昵称: ${item.roster.publicAccount!.nickname}，标签: ${item.roster.publicAccount!.tags.join("、") || "日常"}`,
  );

  const livePlazaPrompt = (core.settings.npcLivePlazaPrompt || "").trim() || DEFAULT_XIAOHONGSHU_NPC_LIVE_PLAZA_PROMPT;
  const systemPrompt = [
    livePlazaPrompt,
    worldviewBlock,
    "<xiaohongshu_npc_identity_guard>",
    "以下名字属于真实用户或角色，普通 NPC 主播严禁冒用：",
    reservedNames.length > 0 ? reservedNames.map(n => `- ${n}`).join("\n") : "- 暂无",
    "</xiaohongshu_npc_identity_guard>",
    "",
    "请生成 4~5 个正在热播的小红书直播间（覆盖闲聊、深夜电台、穿搭颜值、才艺弹唱、职场吐槽、情感连麦等贴合当前世界观的分区）。",
    charHintLines.length > 0
      ? `如果合适，可让以下 1 位公开角色正在开播（填对应 characterId），其余为高活人感 NPC 主播（characterId 留空）：\n${charHintLines.join("\n")}`
      : "本次全部生成高活人感 NPC 主播（characterId 留空）。",
    "",
    "只输出严格 JSON 对象，不要 Markdown 代码块或任何解释：",
    "{",
    '  "rooms": [',
    "    {",
    '      "characterId": "",',
    '      "hostNickname": "主播昵称",',
    '      "title": "吸引人点进来的直播标题（8~22字）",',
    '      "category": "分区短词（如 闲聊 / 深夜电台 / 才艺 / 情感连麦 / 穿搭）",',
    '      "themePrompt": "本场直播间氛围、正在聊的话题与画面感（25~60字）",',
    '      "viewerCount": 320,',
    '      "openingSpeech": "主播刚说的一句开场白或接话",',
    '      "openingDanmaku": [{"senderName":"路人网名","wealthLevel":12,"text":"弹幕内容"}]',
    "    }",
    "  ]",
    "}",
  ].join("\n");

  const raw = await sendLLMRequest(
    apiConfig,
    null,
    [
      { role: "system", content: systemPrompt, _debugMeta: { marker: "xhs_live_plaza_sys" } },
      { role: "user", content: "请生成当前在线的小红书直播广场列表 JSON。", _debugMeta: { marker: "xhs_live_plaza_user" } },
    ],
    [],
    { characterName: "小红书直播广场" },
    { appId: "xiaohongshu", appTags: ["xiaohongshu", "live_plaza"], skipOutputRegex: true },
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

    let hostAccountId = "";
    let hostNickname = cleanText(item.hostNickname, 40) || "小红薯主播";
    let hostAvatar = pickXhsDefaultAvatar(`live_host:${hostNickname}`);
    let hostCharacterId: string | undefined;

    if (matchedChar && matchedChar.roster.publicAccount) {
      const pub = matchedChar.roster.publicAccount;
      hostAccountId = pub.id;
      hostNickname = pub.nickname;
      hostAvatar = pub.avatar;
      hostCharacterId = matchedChar.char.id;
    } else {
      if (reservedSet.has(hostNickname.toLowerCase())) {
        hostNickname = `${hostNickname.slice(0, 8)}Live`;
      }
      hostAccountId = makeXiaohongshuNpcId(hostNickname);
      hostAvatar = pickXhsDefaultAvatar(`npc:${hostNickname}`);
    }

    const viewerCount = parseIntClamped(item.viewerCount, 28, 48000, 260);
    const openingSpeech = cleanText(item.openingSpeech, 180) || "欢迎新进来的宝子们，今天随便唠会儿嗑～";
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
      hostAccountId,
      hostNickname,
      hostAvatar,
      hostCharacterId,
      title: cleanText(item.title, 44) || `${hostNickname}的直播间`,
      category: cleanText(item.category, 14) || "闲聊",
      themePrompt: cleanText(item.themePrompt, 160) || "轻松互动唠嗑",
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
      startedAt: now,
    });
  }

  // 合并进 live bucket（保留用户历史开播与正在进行的房间）
  const liveBucket = loadXhsLiveBucket(ownerUserId);
  const preserved = liveBucket.rooms.filter(r => r.mode === "user_host" || r.status === "ended");
  saveXhsLiveBucket(ownerUserId, {
    ...liveBucket,
    rooms: [...createdRooms, ...preserved].slice(0, 24),
  });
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
};

export async function generateLiveDanmakuBatchWithAI(params: {
  ownerUserId?: string;
  room: XhsLiveRoomV2;
  hostRecentLine?: string;
  hostActionLine?: string;
  triggerHint?: string;
  allowCharacterDropIn?: boolean;
}): Promise<XhsLiveDanmakuBatchResult> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const apiConfig = resolveGlobalApiConfig();
  if (!apiConfig) throw new ChatEngineError("未配置可用 LLM API。");

  const core = loadXhsCoreBucket(ownerUserId);
  const worldviewBlock = formatXhsWorldviewContext(core.worldview);
  const reservedNames = collectAllXhsAccountDisplayNames(ownerUserId);
  const reservedSet = new Set(reservedNames.map(n => n.toLowerCase()));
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
  const systemPrompt = [
    liveDanmakuPrompt,
    worldviewBlock,
    "<xiaohongshu_npc_identity_guard>",
    "以下名字为真实用户或角色，普通路人观众严禁冒用：",
    reservedNames.length > 0 ? reservedNames.map(n => `- ${n}`).join("\n") : "- 暂无",
    "</xiaohongshu_npc_identity_guard>",
    "",
    `直播间信息：主播「${params.room.hostNickname}」，标题「${params.room.title}」，分区「${params.room.category}」，主题「${params.room.themePrompt}」，当前在线 ${params.room.viewerCount} 人。`,
    pkSummary,
    micSummary,
    bagSummary,
    "",
    "请生成接下来 15~25 秒内的 8~12 条实时滚动弹幕，要求活人感爆棚：",
    "- 身份多元：真爱粉、搞笑接梗路人、偶发嘴毒黑粉/杠精、Lv.30~55 高等级大佬/富婆进场飘屏；",
    "- 每条弹幕短平快、口语化（3~24字），紧扣主播刚刚说的话、做的动作、PK 战况或福袋口令，绝不官腔不念经；",
    `- 其中 1~2 条可为观众刷礼物（kind 设为 "gift"，giftId 从以下选：${giftListStr}，普通路人大多刷小红心/冰美式/应援棒，偶尔 Lv.30+ 大佬刷烟花/超跑/游轮）；`,
    "- 其中 1 条可为高等级大佬进场特效（kind 设为 \"enter_vip\"，wealthLevel 在 31~58 之间）。",
    "",
    "只输出严格 JSON 对象，不要 Markdown 代码块或解释：",
    "{",
    '  "viewerDelta": 28,',
    '  "likeDelta": 160,',
    '  "newFollowersDelta": 3,',
    '  "pkOpponentDelta": 0,',
    '  "events": [',
    '    {"kind":"chat | enter_vip | gift","senderName":"网友名","wealthLevel":12,"fanBadge":"可选粉丝牌如真爱粉","text":"弹幕内容","giftId":""}',
    "  ]",
    "}",
  ].filter(Boolean).join("\n");

  const userPrompt = [
    params.hostRecentLine ? `主播刚刚发言：“${params.hostRecentLine}”` : "",
    params.hostActionLine ? `主播刚刚动作/镜头整活：${params.hostActionLine}` : "",
    params.triggerHint ? `当前触发事件：${params.triggerHint}` : "",
    `近期弹幕上下文：\n${recentLog || "（刚开播，观众陆续涌入）"}`,
    "请输出严格 JSON。",
  ].filter(Boolean).join("\n\n");

  const raw = await sendLLMRequest(
    apiConfig,
    null,
    [
      { role: "system", content: systemPrompt, _debugMeta: { marker: "xhs_live_batch_sys" } },
      { role: "user", content: userPrompt, _debugMeta: { marker: "xhs_live_batch_user" } },
    ],
    [],
    { characterName: `小红书直播弹幕:${params.room.title}` },
    { appId: "xiaohongshu", appTags: ["xiaohongshu", "live_danmaku"], skipOutputRegex: true },
  );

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

  // ── 角色空降直播间（100% 走 assembleXhsCharacterTaskPayload + 真实账户扣款） ──
  if (params.allowCharacterDropIn && params.room.mode === "user_host") {
    const participantIds = core.settings.participantCharacterIds;
    const allChars = loadCharacters();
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
          taskTags: ["xiaohongshu", "xhs_live_dropin"],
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
          { appId: "xiaohongshu", appTags: ["xiaohongshu", "xhs_live_dropin"], skipOutputRegex: true },
        );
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
  };
}

// ── 3. 围观角色 / NPC 直播时，主播实时回应用户弹幕或打赏 ─────────────────────

export async function generateWatchRoomHostResponseWithAI(params: {
  ownerUserId?: string;
  room: XhsLiveRoomV2;
  userNickname: string;
  userWealthLevel: number;
  userDanmaku?: string;
  userGift?: { name: string; icon: string; coins: number; count: number };
}): Promise<{
  hostSpeech: string;
  hostAction?: string;
  crowdDanmaku: XhsLiveDanmakuItem[];
}> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const core = loadXhsCoreBucket(ownerUserId);
  const worldviewBlock = formatXhsWorldviewContext(core.worldview);
  const recentLog = params.room.danmaku.slice(-10).map(d => `[${d.senderName}] ${d.text}`).join("\n");
  const userActionDesc = params.userGift
    ? `观众「${params.userNickname}」(Lv.${params.userWealthLevel}) 豪刷了 ${params.userGift.icon}${params.userGift.name} ×${params.userGift.count}（价值 ${params.userGift.coins * params.userGift.count} 薯币）！`
    : `观众「${params.userNickname}」(Lv.${params.userWealthLevel}) 发弹幕说：“${params.userDanmaku || "路过看看"}”`;

  let raw = "";
  if (params.room.hostCharacterId) {
    const taskInstruction = [
      "<xiaohongshu_live_watch_host_reply>",
      "你正在小红书开实时直播，扮演直播间主播 {{char}} 回应观众互动。",
      worldviewBlock,
      `直播间：《${params.room.title}》（分区：${params.room.category}，氛围：${params.room.themePrompt}）`,
      `当前互动：${userActionDesc}`,
      `近期直播间记录：\n${recentLog}`,
      "",
      "要求：",
      "- hostSpeech 是你对着镜头自然说的话（口语、活人感、贴合 {{char}} 人设与对 {{user}} 的态度）；",
      "- hostAction 是你顺手做的小动作/表情（如“低头看了一眼飘屏嘴角微扬”）；",
      "- crowdDanmaku 是 2~3 条旁边围观观众的起哄/接梗弹幕。",
      '只输出严格 JSON：{"hostSpeech":"主播回应","hostAction":"镜头小动作","crowdDanmaku":[{"senderName":"路人名","wealthLevel":9,"text":"弹幕"}]}',
      "{{xiaohongshuBilingualInstruction}}",
      "</xiaohongshu_live_watch_host_reply>",
    ].join("\n");

    const assembled = await assembleXhsCharacterTaskPayload({
      characterId: params.room.hostCharacterId,
      ownerUserId,
      taskIdentifier: "xhs_v2_watch_host_reply",
      taskName: "▸ 小红书 v2 · 角色主播互动",
      taskTags: ["xiaohongshu", "xhs_live_host"],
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
      { appId: "xiaohongshu", appTags: ["xiaohongshu", "xhs_live_host"], skipOutputRegex: true },
    );
  } else {
    const apiConfig = resolveGlobalApiConfig();
    if (!apiConfig) throw new ChatEngineError("未配置可用 LLM API。");
    const sys = [
      `你是小红书主播「${params.room.hostNickname}」，正在直播《${params.room.title}》（${params.room.themePrompt}）。`,
      worldviewBlock,
      `刚刚：${userActionDesc}`,
      "请自然回应观众，并附带 2~3 条围观弹幕。只输出严格 JSON：",
      '{"hostSpeech":"主播回应","hostAction":"可选小动作","crowdDanmaku":[{"senderName":"路人名","wealthLevel":8,"text":"弹幕"}]}',
    ].join("\n");

    raw = await sendLLMRequest(
      apiConfig,
      null,
      [
        { role: "system", content: sys, _debugMeta: { marker: "xhs_live_npc_host_sys" } },
        { role: "user", content: `近期记录：\n${recentLog}\n请输出严格 JSON。`, _debugMeta: { marker: "xhs_live_npc_host_user" } },
      ],
      [],
      { characterName: `小红书主播:${params.room.hostNickname}` },
      { appId: "xiaohongshu", appTags: ["xiaohongshu", "live_npc_host"], skipOutputRegex: true },
    );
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

  return {
    hostSpeech: cleanText(parsed.hostSpeech, 200) || "哈哈谢谢宝子！",
    hostAction: cleanText(parsed.hostAction, 100) || undefined,
    crowdDanmaku,
  };
}

// ── 4. 抽粉丝 / 嘉宾上麦（搞笑真爱粉 / 挑事黑粉 / 披马甲潜伏角色） ────────────

export async function generateLiveMicGuestWithAI(params: {
  ownerUserId?: string;
  room: XhsLiveRoomV2;
  targetCharacterId?: string;
}): Promise<{ slot: XhsLiveMicSlot; openingLine: string }> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const core = loadXhsCoreBucket(ownerUserId);
  const worldviewBlock = formatXhsWorldviewContext(core.worldview);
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
      taskTags: ["xiaohongshu", "xhs_live_mic"],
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
      { appId: "xiaohongshu", appTags: ["xiaohongshu", "xhs_live_mic"], skipOutputRegex: true },
    );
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

  // 随机抽中搞笑真爱粉或嘴毒黑粉路人
  const apiConfig = resolveGlobalApiConfig();
  if (!apiConfig) throw new ChatEngineError("未配置可用 LLM API。");
  const archetype: "superfan" | "troll" = Math.random() < 0.62 ? "superfan" : "troll";
  const sys = [
    `你是小红书直播间《${params.room.title}》刚被主播抽中上麦的观众。`,
    worldviewBlock,
    archetype === "superfan"
      ? "人设：搞笑显眼包真爱粉，激动口嗨又接地气。"
      : "人设：嘴毒挑事乐子人/轻度黑粉，爱抬杠找茬制造节目效果（不涉脏话底线）。",
    '只输出严格 JSON：{"nickname":"网名","openingLine":"接通麦后的第一句话（20~65字）"}',
  ].join("\n");

  const raw = await sendLLMRequest(
    apiConfig,
    null,
    [
      { role: "system", content: sys, _debugMeta: { marker: "xhs_live_mic_npc_sys" } },
      { role: "user", content: "生成上麦观众信息 JSON。", _debugMeta: { marker: "xhs_live_mic_npc_user" } },
    ],
    [],
    { characterName: "小红书直播连麦观众" },
    { appId: "xiaohongshu", appTags: ["xiaohongshu", "live_mic_npc"], skipOutputRegex: true },
  );
  const parsed = parseLooseJsonObject(raw);
  const nickname = cleanText(parsed.nickname, 32) || (archetype === "superfan" ? "显眼包真爱粉" : "午夜杠精薯");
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

// ── 5. 连麦 PK 战局推演（大哥偷塔反杀 + 输家整活惩罚） ────────────────────────

export async function generateLivePkClimaxWithAI(params: {
  ownerUserId?: string;
  room: XhsLiveRoomV2;
  myScore: number;
  opponentScore: number;
  opponentNickname: string;
}): Promise<{
  snipeByName?: string;
  snipeSide?: "me" | "opponent";
  snipeCoins: number;
  snipeAnnouncement: string;
  punishmentText: string;
}> {
  const apiConfig = resolveGlobalApiConfig();
  if (!apiConfig) {
    return {
      snipeCoins: 520,
      snipeSide: "me",
      snipeByName: "神秘榜一大哥",
      snipeAnnouncement: "最后 5 秒！神秘大佬空降偷塔送出炽红超跑！",
      punishmentText: "输家对着镜头用夹子音夸赢家 10 秒钟！",
    };
  }
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const core = loadXhsCoreBucket(ownerUserId);
  const sys = [
    "你是小红书直播连麦 PK 最后 10 秒的戏剧导演。",
    formatXhsWorldviewContext(core.worldview),
    `当前比分：我方主播「${params.room.hostNickname}」(${params.myScore}) vs 对手「${params.opponentNickname}」(${params.opponentScore})。`,
    "请构思一个热闹的收尾偷塔播报 + 一条搞笑无伤大雅的败方整活惩罚。",
    '只输出严格 JSON：{"snipeSide":"me 或 opponent","snipeByName":"大佬网名","snipeCoins":520,"snipeAnnouncement":"偷塔战报（15~45字）","punishmentText":"输家惩罚整活（15~45字）"}',
  ].join("\n");

  const raw = await sendLLMRequest(
    apiConfig,
    null,
    [
      { role: "system", content: sys, _debugMeta: { marker: "xhs_live_pk_sys" } },
      { role: "user", content: "输出 PK 收尾与惩罚 JSON。", _debugMeta: { marker: "xhs_live_pk_user" } },
    ],
    [],
    { characterName: "小红书PK导演" },
    { appId: "xiaohongshu", appTags: ["xiaohongshu", "live_pk"], skipOutputRegex: true },
  );
  const parsed = parseLooseJsonObject(raw);
  const snipeSide: "me" | "opponent" = parsed.snipeSide === "opponent" ? "opponent" : "me";
  return {
    snipeByName: cleanText(parsed.snipeByName, 32) || "路过神豪薯",
    snipeSide,
    snipeCoins: parseIntClamped(parsed.snipeCoins, 199, 5200, 520),
    snipeAnnouncement: cleanText(parsed.snipeAnnouncement, 90) || "最后 3 秒压哨偷塔！全场弹幕炸锅！",
    punishmentText: cleanText(parsed.punishmentText, 90) || "败方对着镜头做三连表情包并深情朗诵一条彩虹屁！",
  };
}
