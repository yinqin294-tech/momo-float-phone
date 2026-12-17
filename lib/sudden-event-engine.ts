// lib/sudden-event-engine.ts
// 突发事件系统 v2 核心引擎（接入世界层、纯代码掷骰、双态成团、现实过滤、人生烙印、跨系统防叠加、多年仿真自检）

import { getRealCalendarDayContext } from "./calendar-china";
import { formatIsoDate } from "./calendar-utils";
import { loadCharacters } from "./character-storage";
import { loadCharacterLifeState, saveCharacterLifeState, applyMoodDecay, isSchoolBreakEffectiveForCharacter } from "./life-engine-storage";
import type {
  CharacterLifeState,
  CharacterSuddenEventState,
  ChatDeclaredIncident,
  LifeImprint,
  LifeImprintHintTag,
  LifeOngoingEvent,
  SuddenEventCategory,
  SuddenEventHistoryEntry,
  SuddenEventTier,
  SuddenEventTuningConfig,
} from "./life-engine-types";
import { loadWorldScheduleSettings, normalizeSuddenEventConfig, DEFAULT_SUDDEN_EVENT_CONFIG } from "./world-schedule-settings";
import type { WorldActivityState } from "./world-schedule-types";

const HOUR_MS = 3600_000;
const DAY_MS = 86_400_000;
const MAX_RECENT_HISTORY = 20;
const MAX_LIFE_IMPRINTS = 5;

export const SUDDEN_EVENT_CATEGORY_LABELS: Record<SuddenEventCategory, string> = {
  career: "职场/学业",
  health: "健康/精力",
  finance: "财务/消费",
  social: "人际摩擦",
  family: "家庭变故",
  commute: "出行交通",
  daily: "日常小摩擦",
  housing: "居住/搬迁",
};

const FREQ_LEVEL_MULTIPLIERS = [0, 0.4, 0.7, 1.0, 1.45, 2.0];

/** 获取某角色当前生效的突发事件配置（全局 + 单角色独立覆盖） */
export function resolveEffectiveSuddenEventConfig(characterId: string): SuddenEventTuningConfig {
  const globalCfg = loadWorldScheduleSettings().suddenEvent ?? DEFAULT_SUDDEN_EVENT_CONFIG;
  const life = loadCharacterLifeState(characterId);
  if (life.suddenEventOverride?.useCustom && life.suddenEventOverride.config) {
    return normalizeSuddenEventConfig(life.suddenEventOverride.config, globalCfg);
  }
  return normalizeSuddenEventConfig(globalCfg, DEFAULT_SUDDEN_EVENT_CONFIG);
}

/** 截断对数正态抽样：产生有长尾的真实周期天数（平稳期可自然抽出一年以上） */
function sampleNonUniformDays(minDays: number, maxDays: number, rng: () => number, longTailBoost = 1.0): number {
  const safeMin = Number.isFinite(minDays) && minDays > 0 ? minDays : 14;
  const safeMax = Number.isFinite(maxDays) && maxDays >= safeMin ? maxDays : safeMin + 30;
  const u1 = Math.max(1e-6, rng());
  const u2 = Math.max(1e-6, rng());
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  // 映射到 [0, 1] 并带轻微右偏长尾
  const skewed = Math.exp(z * 0.48);
  const norm = Math.max(0, Math.min(1.6 * longTailBoost, skewed / 1.35));
  const span = Math.max(1, safeMax - safeMin);
  const sampled = safeMin + span * Math.min(1.55, norm);
  return Math.max(safeMin, Math.round(sampled));
}

/** 根据人设粗略估算初始天生多事程度（首次无数据时兜底，后续 AI 推导或用户可改） */
export function inferInitialTroubleProneness(characterId: string): number {
  try {
    const ch = loadCharacters().find(c => c.id === characterId);
    const text = `${ch?.briefPersona || ""} ${ch?.personality || ""} ${ch?.persona || ""}`;
    if (/创业|老板|总裁|高管|投资|刑警|医生|记者|明星|艺人|赛车|冒险|黑道|雇佣兵/.test(text)) return 1.35;
    if (/退休|隐居|佛系|宅|图书管理|花店|茶馆|老人/.test(text)) return 0.65;
    if (/学生|研究生|实习|打工人|上班族/.test(text)) return 1.0;
  } catch {
    // ignore
  }
  return 1.0;
}

export function ensureSuddenEventState(
  life: CharacterLifeState,
  cfg: SuddenEventTuningConfig,
  now: Date,
  rng: () => number = Math.random,
): CharacterSuddenEventState {
  if (life.suddenEventState && life.suddenEventState.regimeEndsAt && Number.isFinite(Date.parse(life.suddenEventState.regimeEndsAt))) {
    return {
      ...life.suddenEventState,
      recentHistory: Array.isArray(life.suddenEventState.recentHistory) ? life.suddenEventState.recentHistory : [],
      chatDeclaredQueue: Array.isArray(life.suddenEventState.chatDeclaredQueue) ? life.suddenEventState.chatDeclaredQueue : [],
    };
  }
  const calmMin = Number.isFinite(cfg?.calmPeriodMinDays) ? cfg.calmPeriodMinDays : DEFAULT_SUDDEN_EVENT_CONFIG.calmPeriodMinDays;
  const calmMax = Number.isFinite(cfg?.calmPeriodMaxDays) ? cfg.calmPeriodMaxDays : DEFAULT_SUDDEN_EVENT_CONFIG.calmPeriodMaxDays;
  const calmDays = sampleNonUniformDays(calmMin, calmMax, rng, 1.15);
  return {
    regime: "calm",
    regimeEndsAt: new Date(now.getTime() + calmDays * DAY_MS).toISOString(),
    troubleProneness: inferInitialTroubleProneness(life.characterId),
    troublePronenessInferred: false,
    lastRollAt: now.toISOString(),
    recentHistory: [],
    chatDeclaredQueue: [],
  };
}

/** 跨系统统一登记近期事件（购物延误/丢件、金融逾期、聊天状况、剧情写回、突发事件） */
export function recordCrossSystemRecentIncident(
  characterId: string,
  entry: Omit<SuddenEventHistoryEntry, "id" | "at"> & { at?: string },
  now = new Date(),
): void {
  const life = loadCharacterLifeState(characterId);
  const cfg = resolveEffectiveSuddenEventConfig(characterId);
  const st = ensureSuddenEventState(life, cfg, now);
  const cleanTitle = String(entry.title || "").trim().slice(0, 48);
  if (!cleanTitle) return;
  const item: SuddenEventHistoryEntry = {
    id: `seh_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    at: entry.at || now.toISOString(),
    tier: entry.tier,
    category: entry.category,
    title: cleanTitle,
    subTypeTag: entry.subTypeTag,
    source: entry.source,
  };
  const nextHistory = [...st.recentHistory, item].slice(-MAX_RECENT_HISTORY);
  saveCharacterLifeState({
    ...life,
    suddenEventState: {
      ...st,
      recentHistory: nextHistory,
    },
  });
}

/** 聊天中 char 当场说的状况：不走掷骰，登记进队列并计入近期历史，下次日程必织入 */
export function registerChatDeclaredIncident(
  characterId: string,
  input: {
    summary: string;
    category?: SuddenEventCategory;
    location?: string;
    availability?: CharacterLifeState["currentStatus"] extends infer T ? T extends { availability: infer A } ? A : never : never;
  },
  now = new Date(),
): void {
  const clean = input.summary.trim().slice(0, 80);
  if (!clean) return;
  const life = loadCharacterLifeState(characterId);
  const cfg = resolveEffectiveSuddenEventConfig(characterId);
  const st = ensureSuddenEventState(life, cfg, now);
  const item: ChatDeclaredIncident = {
    id: `cdi_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    at: now.toISOString(),
    summary: clean,
    category: input.category ?? "daily",
    location: input.location?.trim().slice(0, 32) || undefined,
    availability: input.availability,
  };
  const nextQueue = [...(st.chatDeclaredQueue || []), item].slice(-5);
  const histEntry: SuddenEventHistoryEntry = {
    id: `seh_chat_${Date.now()}`,
    at: now.toISOString(),
    tier: "minor",
    category: input.category ?? "daily",
    title: clean.slice(0, 36),
    source: "chat",
  };
  saveCharacterLifeState({
    ...life,
    suddenEventState: {
      ...st,
      chatDeclaredQueue: nextQueue,
      recentHistory: [...st.recentHistory, histEntry].slice(-MAX_RECENT_HISTORY),
    },
  });
}

/** 对外暴露：动荡期共振倍率（开启开关且角色处于动荡期时返回 1.25，否则 1.0） */
export function getTurbulenceResonanceMultiplier(characterId: string): number {
  const cfg = resolveEffectiveSuddenEventConfig(characterId);
  if (!cfg.allowTurbulenceResonance || cfg.intensityPreset === "off") return 1.0;
  const life = loadCharacterLifeState(characterId);
  if (life.suddenEventState?.regime === "turbulent") return 1.25;
  return 1.0;
}

/** 掷骰产出给日程生成 Prompt 的指令（纯代码决定出不出事、多大、什么类，AI 只负责具象化） */
export type SuddenEventRollDirective = {
  action: "none" | "continue_ongoing" | "resolve_ongoing" | "chat_declared" | "trigger_new";
  regime: "calm" | "turbulent";
  tier?: SuddenEventTier;
  category?: SuddenEventCategory;
  categoryLabel?: string;
  causalHint?: string;
  chatDeclared?: ChatDeclaredIncident;
  ongoingEvent?: LifeOngoingEvent;
  /** 本次大事件收尾时是否要求顺带输出一句人生烙印 */
  requestLifeImprint?: boolean;
  /** 更新后的节律状态（调用方落盘） */
  nextState: CharacterSuddenEventState;
  /** 注入日程 Prompt 的极简指令文本 */
  promptDirective: string;
};

/**
 * 核心代码掷骰函数（纯函数风格，支持注入 rng 用于多年仿真自检）
 */
export function rollSuddenEventForSchedule(params: {
  life: CharacterLifeState;
  cfg: SuddenEventTuningConfig;
  now: Date;
  currentActivityState?: WorldActivityState;
  currentLocationName?: string;
  financeStressHint?: boolean;
  rng?: () => number;
}): SuddenEventRollDirective {
  const rng = params.rng ?? Math.random;
  const { life, cfg, now } = params;
  const nowMs = now.getTime();
  let st = ensureSuddenEventState(life, cfg, now, rng);

  const lastRollMs = st.lastRollAt ? Date.parse(st.lastRollAt) : nowMs - 30 * 60_000;
  const elapsedHours = Number.isFinite(lastRollMs) ? Math.max(0.25, (nowMs - lastRollMs) / HOUR_MS) : 0.5;
  st = { ...st, lastRollAt: now.toISOString() };

  // 1) 强度关闭 → 严格不出新事件（已有进行中事件仍正常收尾）
  if (cfg.intensityPreset === "off") {
    return {
      action: "none",
      regime: "calm",
      nextState: st,
      promptDirective: "【事件节律】当前已关闭突发事件，请按平稳日常安排，不要制造突发麻烦。",
    };
  }

  // 2) 平稳期 / 动荡期自然翻转（非均匀长度）
  const regimeEndMs = Date.parse(st.regimeEndsAt);
  if (Number.isFinite(regimeEndMs) && nowMs >= regimeEndMs) {
    if (st.regime === "calm") {
      const turbDays = sampleNonUniformDays(cfg.turbulentPeriodMinDays, cfg.turbulentPeriodMaxDays, rng, 1.0);
      st = {
        ...st,
        regime: "turbulent",
        regimeEndsAt: new Date(nowMs + turbDays * DAY_MS).toISOString(),
      };
    } else {
      const calmDays = sampleNonUniformDays(cfg.calmPeriodMinDays, cfg.calmPeriodMaxDays, rng, 1.15);
      st = {
        ...st,
        regime: "calm",
        regimeEndsAt: new Date(nowMs + calmDays * DAY_MS).toISOString(),
      };
    }
  }

  // 3) 聊天中角色当场口述的状况优先织入（不走掷骰）
  if (st.chatDeclaredQueue && st.chatDeclaredQueue.length > 0) {
    const [first, ...rest] = st.chatDeclaredQueue;
    st = { ...st, chatDeclaredQueue: rest };
    return {
      action: "chat_declared",
      regime: st.regime,
      tier: "minor",
      category: first.category ?? "daily",
      chatDeclared: first,
      nextState: st,
      promptDirective: `【聊天状况织入】角色刚才在聊天中提到：「${first.summary}」${first.location ? `（@${first.location}）` : ""}，请将其自然织入本次日程，勿与已有状态冲突。`,
    };
  }

  // 4) 有进行中的中/大事件 → 禁止叠加新大麻烦，优先延续或到点收尾
  const ongoing = life.ongoingEvent?.status === "active" ? life.ongoingEvent : null;
  if (ongoing) {
    const expEndMs = ongoing.expectedEndAt ? Date.parse(ongoing.expectedEndAt) : NaN;
    const startedMs = Date.parse(ongoing.startedAt) || nowMs;
    const fallbackMaxMs = (ongoing.tier === "major" ? 14 : 4) * DAY_MS;
    const shouldResolve = (Number.isFinite(expEndMs) && nowMs >= expEndMs) || (nowMs - startedMs >= fallbackMaxMs);

    if (shouldResolve) {
      const isMajor = ongoing.tier === "major";
      return {
        action: "resolve_ongoing",
        regime: st.regime,
        tier: ongoing.tier ?? "medium",
        ongoingEvent: ongoing,
        requestLifeImprint: isMajor,
        nextState: st,
        promptDirective: [
          `【事件自然收尾】进行中的${isMajor ? "大事件" : "中波折"}「${ongoing.title}」已到收束阶段，请在本次日程中自然交代其结束/暂告一段落。`,
          isMajor ? `同时在返回 JSON 的 lifeImprint 字段顺带写一句 ≤24 字的行为/态度微调（如“开始惜命，不再通宵硬扛”），不可修改核心性格。` : "",
        ].filter(Boolean).join(""),
      };
    }

    return {
      action: "continue_ongoing",
      regime: st.regime,
      tier: ongoing.tier ?? "medium",
      ongoingEvent: ongoing,
      nextState: st,
      promptDirective: `【延续进行中事件】「${ongoing.title}」（${ongoing.summary}｜待续：${ongoing.pendingThread}）仍在进行中。本次日程必须优先延续该事件，不可叠加新的中/大麻烦，地点与可触达性需保持一致${ongoing.locationName ? `（参考地点：${ongoing.locationName}）` : ""}。`,
    };
  }

  // 5) 现实硬过滤：睡觉/飞行途中不触发常规新事件
  if (params.currentActivityState === "sleeping") {
    return {
      action: "none",
      regime: st.regime,
      nextState: st,
      promptDirective: "【事件节律】角色正在休息睡觉，保持安静平稳，不触发突发事件。",
    };
  }

  // 6) 三池独立掷骰（大事件 → 中波折 → 小插曲）
  const presetMul =
    cfg.intensityPreset === "calm" ? 0.55 :
    cfg.intensityPreset === "dramatic" ? 1.7 :
    1.0;
  const charMul = Math.max(0.4, Math.min(1.8, st.troubleProneness || 1.0));
  const effHours = Math.min(elapsedHours, 72); // 超长离线截顶，最多结算 1 件

  // 时间跨度门控：刚聊完/刚推进不足 1 小时，只允许小插曲，锁死中/大事件
  const canRollMediumOrMajor = elapsedHours >= 1.0;

  const checkCooldown = (lastIso: string | undefined, minDays: number): boolean => {
    if (!lastIso) return true;
    const ms = Date.parse(lastIso);
    if (!Number.isFinite(ms)) return true;
    return (nowMs - ms) >= minDays * DAY_MS;
  };

  // 基础每小时风险率（按「真实」档校准：小插曲 ~7天1次，中波折动荡期集中、年均3~5次，大事件 1.5~2年0~1次）
  const minorBaseLambda = 1 / (7.5 * 24);
  const mediumBaseLambda = 1 / (75 * 24);
  const majorBaseLambda = 1 / (560 * 24);

  const regimeMinorMul = st.regime === "turbulent" ? 1.85 : 0.75;
  const regimeMediumMul = st.regime === "turbulent" ? 4.2 : 0.16;
  const regimeMajorMul = st.regime === "turbulent" ? 2.4 : 0.3;

  const minorFreqMul = FREQ_LEVEL_MULTIPLIERS[cfg.minorFreqLevel] ?? 1.0;
  const mediumFreqMul = FREQ_LEVEL_MULTIPLIERS[cfg.mediumFreqLevel] ?? 1.0;
  const majorFreqMul = FREQ_LEVEL_MULTIPLIERS[cfg.majorFreqLevel] ?? 1.0;

  let hitTier: SuddenEventTier | null = null;

  // 6a. 大事件池
  if (canRollMediumOrMajor && checkCooldown(st.lastMajorAt, cfg.majorMinIntervalDays)) {
    const pMajor = 1 - Math.exp(-majorBaseLambda * majorFreqMul * presetMul * charMul * regimeMajorMul * effHours);
    if (rng() < pMajor) hitTier = "major";
  }

  // 6b. 中波折池
  if (!hitTier && canRollMediumOrMajor && checkCooldown(st.lastMediumAt, cfg.mediumMinIntervalDays)) {
    const pMedium = 1 - Math.exp(-mediumBaseLambda * mediumFreqMul * presetMul * charMul * regimeMediumMul * effHours);
    if (rng() < pMedium) hitTier = "medium";
  }

  // 6c. 小插曲池（最短冷却 12 小时）
  if (!hitTier && checkCooldown(st.lastMinorAt, 0.5)) {
    const pMinor = 1 - Math.exp(-minorBaseLambda * minorFreqMul * presetMul * charMul * regimeMinorMul * effHours);
    if (rng() < pMinor) hitTier = "minor";
  }

  if (!hitTier) {
    return {
      action: "none",
      regime: st.regime,
      nextState: st,
      promptDirective: st.regime === "calm"
        ? "【事件节律】当前处于平稳期，请按安静踏实的日常推进，允许平淡无奇，不要自行制造突发麻烦。"
        : "【事件节律】本次无新突发事件，按常规节奏推进。",
    };
  }

  // 7) 现实类别过滤 + 心情/金融软加权 + 近期去重
  const blocked = new Set(cfg.blockedCategories);
  const todayIso = formatIsoDate(now);
  const includeSchoolBreak = isSchoolBreakEffectiveForCharacter(life);
  const dayCtx = getRealCalendarDayContext(todayIso, {
    includeSchoolBreak,
    schoolBreakRange: life.profile.schoolBreakRange,
  });
  const isHolidayOrBreak = /节|假|寒假|暑假|春节|国庆/.test(dayCtx.summaryText);
  const decayedMood = applyMoodDecay(life.mood, now);

  const candidates: Array<{ cat: SuddenEventCategory; weight: number }> = [
    { cat: "career", weight: isHolidayOrBreak ? 0.15 : 1.0 },
    { cat: "health", weight: decayedMood.energy < -25 ? 1.85 : 0.9 },
    { cat: "finance", weight: params.financeStressHint ? 1.45 : 0.8 },
    { cat: "social", weight: 0.9 },
    { cat: "family", weight: hitTier === "minor" ? 0.35 : 0.95 },
    { cat: "commute", weight: params.currentActivityState === "home" ? 0.05 : 1.0 },
    { cat: "daily", weight: hitTier === "minor" ? 1.5 : 0.2 },
    { cat: "housing", weight: hitTier === "minor" ? 0.25 : 0.7 },
  ].filter(c => !blocked.has(c.cat) && c.weight > 0.01);

  if (candidates.length === 0) {
    return {
      action: "none",
      regime: st.regime,
      nextState: st,
      promptDirective: "【事件节律】按正常日常推进。",
    };
  }

  // 近期同类别降权（防连发）
  const lastHist = st.recentHistory[st.recentHistory.length - 1];
  for (const c of candidates) {
    if (lastHist && lastHist.category === c.cat) {
      c.weight *= 0.18;
    }
  }

  const totalW = candidates.reduce((s, c) => s + c.weight, 0);
  let pickRoll = rng() * totalW;
  let pickedCat: SuddenEventCategory = candidates[0].cat;
  for (const c of candidates) {
    pickRoll -= c.weight;
    if (pickRoll <= 0) {
      pickedCat = c.cat;
      break;
    }
  }

  // 8) 因果牵连 vs 天外飞来
  let causalHint: string | undefined;
  if (st.lastCausalSeed && st.lastCausalAt) {
    const seedAgeDays = (nowMs - Date.parse(st.lastCausalAt)) / DAY_MS;
    if (Number.isFinite(seedAgeDays) && seedAgeDays <= 30 && rng() < cfg.chainTendency) {
      causalHint = st.lastCausalSeed;
      st = { ...st, lastCausalSeed: undefined, lastCausalAt: undefined };
    }
  }

  // 9) 更新冷却时间戳；大事件发生后 75% 概率推入动荡期
  const nowIso = now.toISOString();
  if (hitTier === "minor") st = { ...st, lastMinorAt: nowIso };
  if (hitTier === "medium") st = { ...st, lastMediumAt: nowIso };
  if (hitTier === "major") {
    st = { ...st, lastMajorAt: nowIso };
    if (rng() < 0.75) {
      const turbDays = sampleNonUniformDays(cfg.turbulentPeriodMinDays, cfg.turbulentPeriodMaxDays, rng, 1.0);
      st = {
        ...st,
        regime: "turbulent",
        regimeEndsAt: new Date(nowMs + turbDays * DAY_MS).toISOString(),
      };
    }
  }

  const tierLabel = hitTier === "major" ? "大事件（人生节点，需持续多日）" : hitTier === "medium" ? "中波折（阶段性麻烦，拖尾2~5天）" : "小插曲（日常小摩擦）";
  const catLabel = SUDDEN_EVENT_CATEGORY_LABELS[pickedCat];
  const recentTitles = st.recentHistory.slice(-6).map(h => h.title).join("、");

  const promptDirective = [
    `【代码掷骰命中突发事件】分量：${tierLabel}｜类别：${catLabel}。`,
    causalHint ? `因果引子：可自然承接前因「${causalHint}」。` : `本次为独立事件，无需强行关联旧事。`,
    recentTitles ? `近期已发生（严禁重复）：${recentTitles}。` : "",
    `请结合角色人设、当前位置(${params.currentLocationName || "当前地点"})与现实日历(${dayCtx.summaryText})将其自然具象化进本次日程，不预告未来结局。`,
  ].filter(Boolean).join("");

  return {
    action: "trigger_new",
    regime: st.regime,
    tier: hitTier,
    category: pickedCat,
    categoryLabel: catLabel,
    causalHint,
    nextState: st,
    promptDirective,
  };
}

/** 写入或更新一条人生烙印（上限 5 条，不改人设卡，满额时优先淡出最旧且未锁定的条目） */
export function addOrUpdateLifeImprint(
  characterId: string,
  input: {
    id?: string;
    text: string;
    sourceEventTitle?: string;
    hintTag?: LifeImprintHintTag;
    lockedByUser?: boolean;
  },
  now = new Date(),
): CharacterLifeState {
  const cleanText = input.text.trim().slice(0, 25);
  const life = loadCharacterLifeState(characterId);
  if (!cleanText) return life;
  const nowIso = now.toISOString();
  const list = [...(life.lifeImprints ?? [])];

  if (input.id) {
    const idx = list.findIndex(i => i.id === input.id);
    if (idx >= 0) {
      list[idx] = {
        ...list[idx],
        text: cleanText,
        hintTag: input.hintTag ?? list[idx].hintTag,
        lockedByUser: input.lockedByUser ?? list[idx].lockedByUser,
        updatedAt: nowIso,
      };
      return saveCharacterLifeState({ ...life, lifeImprints: list });
    }
  }

  const entry: LifeImprint = {
    id: `imp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    text: cleanText,
    sourceEventTitle: (input.sourceEventTitle || "人生经历").trim().slice(0, 32),
    hintTag: input.hintTag ?? "other",
    createdAt: nowIso,
    updatedAt: nowIso,
    lockedByUser: Boolean(input.lockedByUser),
  };

  if (list.length >= MAX_LIFE_IMPRINTS) {
    const evictIdx = list.findIndex(i => !i.lockedByUser);
    if (evictIdx >= 0) list.splice(evictIdx, 1);
    else list.shift();
  }
  list.push(entry);
  return saveCharacterLifeState({ ...life, lifeImprints: list });
}

export function removeLifeImprint(characterId: string, imprintId: string): CharacterLifeState {
  const life = loadCharacterLifeState(characterId);
  return saveCharacterLifeState({
    ...life,
    lifeImprints: (life.lifeImprints ?? []).filter(i => i.id !== imprintId),
  });
}

/**
 * 多年纯逻辑仿真自检函数（零 AI 调用，以 6 小时为步长快进模拟指定年数）
 * 用于验收：长平稳期、短期成团、关闭归零、高强度平稳期缩短、活跃事件期零叠加
 */
export function simulateSuddenEventsOverYears(
  cfg: SuddenEventTuningConfig,
  years = 4,
  seed = 42,
): {
  totalDays: number;
  minorCount: number;
  mediumCount: number;
  majorCount: number;
  maxGapDaysBetweenMediumOrMajor: number;
  minGapDaysBetweenMediumOrMajor: number;
  overlappingMajorOrMediumCount: number;
} {
  let s = seed >>> 0;
  const rng = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };

  const startMs = Date.UTC(2026, 0, 1, 8, 0, 0);
  const stepHours = 6;
  const totalSteps = Math.round((years * 365 * 24) / stepHours);

  let life: CharacterLifeState = {
    characterId: "sim_char",
    enabled: true,
    blockReplyWhenUnreachable: true,
    lastSimulatedAt: null,
    profile: {
      inferred: true,
      roleSummary: "产品经理",
      rhythmHint: "朝九晚六",
      wealthTier: "comfortable",
      schoolBreakMode: "off",
      inferredSchoolBreakAffected: false,
      cohabiting: false,
    },
    mood: {
      axes: { pleasure: 10, energy: 10, stability: 10, connection: 10 },
      baseline: { pleasure: 10, energy: 10, stability: 10, connection: 10 },
      decayRatePerHour: { pleasure: 0.1, energy: 0.1, stability: 0.1, connection: 0.1 },
      description: "平稳",
      updatedAt: new Date(startMs).toISOString(),
    },
    currentStatus: null,
    pendingAnchors: [],
    ongoingEvent: null,
    recentSuddenEventTitles: [],
    placePool: [],
    dislikedPlaces: [],
    temporaryTrip: null,
    commitments: [],
    unreachableNotice: { pendingCount: 0 },
    milestones: [],
    autoPromoteMajorToMemory: true,
    autoForgetRoutineAfter7Days: true,
    updatedAt: new Date(startMs).toISOString(),
  };

  let minorCount = 0;
  let mediumCount = 0;
  let majorCount = 0;
  let overlappingMajorOrMediumCount = 0;
  const significantDays: number[] = [];

  for (let i = 0; i < totalSteps; i += 1) {
    const now = new Date(startMs + i * stepHours * HOUR_MS);
    const res = rollSuddenEventForSchedule({
      life,
      cfg,
      now,
      currentActivityState: "working",
      rng,
    });
    life = { ...life, suddenEventState: res.nextState };

    if (res.action === "trigger_new") {
      if (res.tier === "minor") {
        minorCount += 1;
      } else if (res.tier === "medium" || res.tier === "major") {
        if (life.ongoingEvent?.status === "active") {
          overlappingMajorOrMediumCount += 1;
        }
        if (res.tier === "medium") mediumCount += 1;
        if (res.tier === "major") majorCount += 1;
        significantDays.push((i * stepHours) / 24);
        const durDays = res.tier === "major" ? 10 : 3;
        life.ongoingEvent = {
          id: `sim_ev_${i}`,
          title: `模拟${res.tier}`,
          summary: "模拟中",
          startedAt: now.toISOString(),
          lastUpdatedAt: now.toISOString(),
          pendingThread: "处理中",
          status: "active",
          tier: res.tier,
          category: res.category,
          expectedEndAt: new Date(now.getTime() + durDays * DAY_MS).toISOString(),
        };
      }
    } else if (res.action === "resolve_ongoing") {
      life.ongoingEvent = null;
    }
  }

  let maxGap = 0;
  let minGap = significantDays.length >= 2 ? Infinity : 0;
  for (let i = 1; i < significantDays.length; i += 1) {
    const g = significantDays[i] - significantDays[i - 1];
    if (g > maxGap) maxGap = g;
    if (g < minGap) minGap = g;
  }

  return {
    totalDays: years * 365,
    minorCount,
    mediumCount,
    majorCount,
    maxGapDaysBetweenMediumOrMajor: Math.round(maxGap),
    minGapDaysBetweenMediumOrMajor: minGap === Infinity ? 0 : Math.round(minGap),
    overlappingMajorOrMediumCount,
  };
}
