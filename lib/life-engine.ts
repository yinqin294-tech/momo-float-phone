import { loadCharacters } from "./character-storage";
import { loadChatMessages, loadChatSessions } from "./chat-storage";
import {
  loadApiConfigs,
  loadBindingConfig,
  loadPresets,
  loadRegexes,
  loadWorldBooks,
  resolveBinding,
} from "./settings-storage";
import { applyOutputRegex, assemblePromptPayload, type AssemblerInput, type LLMMessage } from "./llm-prompt-assembler";
import { MacroEngine } from "./macro-engine";
import { loadMemoryConfig } from "./memory-storage";
import { retrieveCoreMemoriesForPrompt, retrieveMemoriesForPrompt } from "./memory-service";
import { formatCoreMemories, formatLongTermMemories } from "./memory-injector";
import { prepareShortTermContext } from "./short-term-assembler";
import { sendLLMRequest } from "./chat-engine";
import { getRealCalendarDayContext } from "./calendar-china";
import {
  deduplicateAndMergeScheduleItems,
  isCalendarLinkedToApps,
  isCharacterLifeAutoSyncEnabled,
  loadCalendarConfig,
  loadCalendarWeekPlan,
  normalizeGeneratedScheduleItems,
  replaceCalendarWeekItems,
} from "./calendar-storage";
import {
  formatIsoDate,
  getWeekStartIso,
  isCalendarTimeRangeAllowed,
  normalizeTime,
  parseIsoDate,
  pickScheduleColorKey,
  sanitizeScheduleEmoji,
  timeToMinutes,
} from "./calendar-utils";
import type { CalendarAvailability, CalendarImportanceTier, CalendarItemKind, CalendarScheduleItem } from "./calendar-types";
import type {
  CharacterLifeState,
  LifeAvailability,
  LifeCommitmentKind,
  LifeCurrentStatus,
  LifeMilestoneCategory,
  LifeMilestoneTier,
  LifeMoodAxes,
  LifeOngoingEvent,
  LifePlaceTag,
  LifeTemporaryTrip,
} from "./life-engine-types";
import {
  applyMoodDecay,
  clampDecayRate,
  clampMoodAxis,
  isSchoolBreakEffectiveForCharacter,
  loadCharacterLifeState,
  loadRecentElapsedScheduleItems,
  runLifeRoutinePruneNow,
  saveCharacterLifeState,
  upsertLifeMilestone,
} from "./life-engine-storage";
import {
  loadUpcomingReminders,
  promoteLifeEventToNativeMemory,
} from "./life-memory-bridge";
import {
  getFacingMapContextForLifeEngine,
  syncCalendarLocationsToFacingMap,
} from "./facing-calendar-map-bridge";
import { resolveSessionOwnership } from "./data-access";
import {
  resolveCharacterBoundUserIdentity,
  resolveCohabitingUserPresence,
  type CohabitingUserPresence,
} from "./cohabitation-presence";
import {
  collectIntelScheduleHintsForCharacter,
  syncOngoingEventToIntelCommission,
} from "./world-intel-bridge";
import {
  resolveEffectiveSuddenEventConfig,
  rollSuddenEventForSchedule,
  recordCrossSystemRecentIncident,
  type SuddenEventRollDirective,
} from "./sudden-event-engine";
import type { WorldBookConfig, RegexConfig } from "./settings-types";

export type LifeSimulationResult = {
  success: boolean;
  skipped?: boolean;
  reason?: string;
  error?: string;
  addedCount?: number;
  state?: CharacterLifeState;
};

type ChatWindowAnchor = {
  date: string;
  startTime: string;
  endTime: string;
  messageCount: number;
  snippet: string;
};

type RawLifeBlock = {
  date?: string;
  startTime?: string;
  endTime?: string;
  location?: string;
  title?: string;
  emoji?: string;
  availability?: string;
  kind?: string;
  importanceTier?: string;
  detail?: string;
  moodNote?: string;
  placeTier?: number;
  isSuddenEvent?: boolean;
};

type RawMemoryCandidate = {
  title?: string;
  summary?: string;
  date?: string;
  importance?: number;
  target?: "long_term" | "core";
};

type RawUnlockedMilestone = {
  title?: string;
  category?: string;
  tier?: string;
  emoji?: string;
  date?: string;
  summary?: string;
  characterQuote?: string;
};

type RawLifeSimulationPayload = {
  profile?: {
    roleSummary?: string;
    rhythmHint?: string;
    wealthTier?: string;
    schoolBreakAffected?: boolean;
  };
  blocks?: RawLifeBlock[];
  mood?: {
    axes?: Partial<LifeMoodAxes>;
    baseline?: Partial<LifeMoodAxes>;
    decayRatePerHour?: Partial<LifeMoodAxes>;
    description?: string;
  };
  currentStatus?: {
    activity?: string;
    location?: string;
    availability?: string;
    reason?: string;
    emoji?: string;
    expectedDurationMinutes?: number;
  };
  ongoingEvent?: {
    action?: "none" | "start" | "continue" | "resolve";
    title?: string;
    summary?: string;
    pendingThread?: string;
  };
  placeUpdates?: {
    addPreferred?: Array<{ name?: string; weight?: number; note?: string }>;
    dislike?: string[];
    startTrip?: {
      destination?: string;
      reason?: string;
      tier?: number;
      expectedReturnDate?: string;
      places?: string[];
    };
    endTrip?: boolean;
  };
  commitmentUpdates?: Array<{
    action?: "add" | "complete" | "friction";
    kind?: string;
    title?: string;
    detail?: string;
    targetDate?: string;
    frictionNote?: string;
  }>;
  memoryCandidates?: RawMemoryCandidate[];
  unlockedMilestone?: RawUnlockedMilestone | null;
};

const inFlightSimulations = new Map<string, Promise<LifeSimulationResult>>();

function formatHHMM(date: Date): string {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function normalizeAvailability(value: unknown): LifeAvailability {
  if (value === "busy" || value === "忙碌") return "busy";
  if (value === "unreachable" || value === "不可触达") return "unreachable";
  return "available";
}

function normalizeItemKind(value: unknown): CalendarItemKind {
  if (value === "chat" || value === "event" || value === "anchor" || value === "reminder") return value;
  return "activity";
}

function normalizeImportanceTier(value: unknown, isSudden?: boolean): CalendarImportanceTier {
  if (value === "milestone") return "milestone";
  if (value === "major") return "major";
  if (value === "notable") return "notable";
  if (isSudden) return "notable";
  return "routine";
}

function normalizeMilestoneCategory(value: unknown): LifeMilestoneCategory {
  if (value === "relationship" || value === "growth" || value === "habit" || value === "footprint") return value;
  return "relationship";
}

function normalizeMilestoneTier(value: unknown): LifeMilestoneTier {
  if (value === "imprint" || value === "milestone" || value === "moment") return value;
  return "milestone";
}

function normalizePlaceTier(value: unknown): 0 | 1 | 2 | 3 | 4 | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const n = Math.round(value);
  if (n >= 0 && n <= 4) return n as 0 | 1 | 2 | 3 | 4;
  return undefined;
}

function normalizeWealthTier(value: unknown): CharacterLifeState["profile"]["wealthTier"] | undefined {
  if (
    value === "tight" ||
    value === "modest" ||
    value === "comfortable" ||
    value === "affluent" ||
    value === "wealthy"
  ) {
    return value;
  }
  return undefined;
}

function normalizeCommitmentKind(value: unknown): LifeCommitmentKind {
  if (value === "habit" || value === "习惯" || value === "目标") return "habit";
  if (value === "restraint" || value === "克制") return "restraint";
  return "once";
}

function listDatesBetween(startDate: Date, endDate: Date): string[] {
  const startIso = formatIsoDate(startDate);
  const endIso = formatIsoDate(endDate);
  const dates: string[] = [];
  const cursor = parseIsoDate(startIso);
  const endObj = parseIsoDate(endIso);
  let guard = 0;
  while (cursor.getTime() <= endObj.getTime() && guard < 14) {
    dates.push(formatIsoDate(cursor));
    cursor.setDate(cursor.getDate() + 1);
    guard += 1;
  }
  return dates;
}

/**
 * 提取角色与用户在 [fromDate, now] 期间的真实聊天片段，作为「与用户聊天」平等活动块锚点。
 */
function collectChatWindowsInRange(
  characterId: string,
  fromDate: Date,
  now: Date,
  boundUserEntityId?: string | null,
): ChatWindowAnchor[] {
  const sessions = loadChatSessions().filter(s => {
    if (s.isGroup || s.chatAccountId || s.contactId !== characterId) return false;
    if (!boundUserEntityId) return true;
    const own = resolveSessionOwnership(s);
    return own.ownerUserIds.includes(boundUserEntityId);
  });
  if (sessions.length === 0) return [];
  const fromMs = fromDate.getTime();
  const nowMs = now.getTime();

  const relevant: Array<{ timeMs: number; role: string; text: string }> = [];
  for (const session of sessions) {
    const msgs = loadChatMessages(session.id);
    for (const msg of msgs) {
      if (msg.role !== "user" && msg.role !== "assistant") continue;
      if (msg.mediaType === "tool_notice" || msg.mediaType === "tool_result") continue;
      const t = new Date(msg.createdAt).getTime();
      if (!Number.isFinite(t) || t < fromMs || t > nowMs) continue;
      const text = (msg.content || msg.mediaData?.label || "").replace(/\s+/g, " ").trim();
      if (!text) continue;
      relevant.push({ timeMs: t, role: msg.role, text: text.slice(0, 48) });
    }
  }
  if (relevant.length === 0) return [];
  relevant.sort((a, b) => a.timeMs - b.timeMs);

  const clusters: Array<typeof relevant> = [];
  let currentCluster: typeof relevant = [relevant[0]];
  for (let i = 1; i < relevant.length; i += 1) {
    const prev = relevant[i - 1];
    const cur = relevant[i];
    const sameDay = formatIsoDate(new Date(prev.timeMs)) === formatIsoDate(new Date(cur.timeMs));
    if (sameDay && cur.timeMs - prev.timeMs <= 25 * 60_000) {
      currentCluster.push(cur);
    } else {
      clusters.push(currentCluster);
      currentCluster = [cur];
    }
  }
  clusters.push(currentCluster);

  return clusters.slice(-8).map(cluster => {
    const firstDate = new Date(cluster[0].timeMs);
    const lastDate = new Date(cluster[cluster.length - 1].timeMs);
    const endDate = lastDate.getTime() - firstDate.getTime() < 5 * 60_000
      ? new Date(Math.min(nowMs, firstDate.getTime() + 10 * 60_000))
      : lastDate;
    const sample = cluster.slice(0, 3).map(m => `${m.role === "user" ? "用户" : "角色"}:${m.text}`).join(" / ");
    return {
      date: formatIsoDate(firstDate),
      startTime: formatHHMM(firstDate),
      endTime: formatHHMM(endDate),
      messageCount: cluster.length,
      snippet: sample.slice(0, 120),
    };
  });
}

function stripThinkingAndFences(raw: string): string {
  return raw
    .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
}

function parseLifeSimulationJson(rawText: string): RawLifeSimulationPayload | null {
  const cleaned = stripThinkingAndFences(rawText);
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace < 0 || lastBrace <= firstBrace) return null;
  const candidate = cleaned.slice(firstBrace, lastBrace + 1);
  try {
    return JSON.parse(candidate) as RawLifeSimulationPayload;
  } catch {
    // 尝试修复常见尾逗号问题
    try {
      const repaired = candidate.replace(/,\s*([}\]])/g, "$1");
      return JSON.parse(repaired) as RawLifeSimulationPayload;
    } catch {
      return null;
    }
  }
}

function buildLifeSimulationInstruction(params: {
  characterName: string;
  userName: string;
  cohabitingPresence: CohabitingUserPresence;
  intelHints: string[];
  suddenDirective?: SuddenEventRollDirective;
  state: CharacterLifeState;
  fromDate: Date;
  now: Date;
  decayedMood: LifeMoodAxes;
  chatWindows: ChatWindowAnchor[];
  recentSchedule: CalendarScheduleItem[];
}): string {
  const { characterName, userName, cohabitingPresence, intelHints, suddenDirective, state, fromDate, now, decayedMood, chatWindows, recentSchedule } = params;
  const fromIso = formatIsoDate(fromDate);
  const fromHHMM = formatHHMM(fromDate);
  const nowIso = formatIsoDate(now);
  const nowHHMM = formatHHMM(now);
  const includeSchoolBreak = isSchoolBreakEffectiveForCharacter(state);

  const coveredDates = listDatesBetween(fromDate, now);
  const realCalendarLines = coveredDates.map(iso =>
    `- ${getRealCalendarDayContext(iso, { includeSchoolBreak, schoolBreakRange: state.profile.schoolBreakRange }).summaryText}`,
  );

  const placePoolLines = state.temporaryTrip
    ? [
      `【当前处于出差/旅行临时地点池（Tier ${state.temporaryTrip.tier}）】目的地：${state.temporaryTrip.destination}（原因：${state.temporaryTrip.reason}，预计返程：${state.temporaryTrip.expectedReturnDate || "未定"}）`,
      `临时可用地点：${state.temporaryTrip.places.join("、") || state.temporaryTrip.destination}`,
    ]
    : state.placePool.length > 0
      ? state.placePool.slice(0, 20).map(p =>
        `- ${p.name}（权重${p.weight}，已去${p.visitCount}次${p.lastVisitedAt ? `，上次${p.lastVisitedAt.slice(0, 10)}` : ""}${p.note ? `，${p.note}` : ""}）`,
      )
      : ["（尚未建立常去地点池，请结合角色人设、职业与经济水平自然建立 4~8 个日常常去纯文字地点标签）"];

  const dislikedLine = state.dislikedPlaces.length > 0
    ? `不喜欢/已拉黑地点（权重为 0，不再主动前往）：${state.dislikedPlaces.join("、")}`
    : "无";

  const facingMapCtx = getFacingMapContextForLifeEngine(state.characterId);
  const facingMapLines: string[] = [];
  if (facingMapCtx.localPlaces.length > 0) {
    facingMapLines.push(`- 面对面联动主地图「${facingMapCtx.localAtlasName || "生活地图"}」已有地点（可自然优先前往或在此基础上探索现实新地点）：${facingMapCtx.localPlaces.join("、")}`);
  }
  for (const foreign of facingMapCtx.foreignAtlases) {
    if (foreign.places.length > 0) {
      facingMapLines.push(`- 面对面已建国外地图「${foreign.name}」地点：${foreign.places.join("、")}`);
    }
  }

  const anchorLines = state.pendingAnchors.length > 0
    ? state.pendingAnchors.map(a =>
      `- [${a.createdAt.slice(0, 16).replace("T", " ")}] ${a.activity}${a.location ? ` @${a.location}` : ""}${a.availability ? ` (${a.availability})` : ""}${a.durationMinutes ? ` 约${a.durationMinutes}分钟` : ""}`,
    )
    : ["无"];

  const chatLines = chatWindows.length > 0
    ? chatWindows.map(w => `- ${w.date} ${w.startTime}-${w.endTime}（共${w.messageCount}条消息）：${w.snippet}`)
    : ["该时段暂无聊天记录"];

  const activeCommitments = state.commitments.filter(c => c.status === "active");
  const commitmentLines = activeCommitments.length > 0
    ? activeCommitments.map(c => {
      const kindLabel = c.kind === "once" ? "一次性约定" : c.kind === "habit" ? "长期习惯/目标" : "在意用户的克制";
      return `- [${kindLabel}] ${c.title}${c.targetDate ? `（日期:${c.targetDate}）` : ""}${c.detail ? `：${c.detail}` : ""}${c.lastFrictionNote ? `（上次痕迹：${c.lastFrictionNote}）` : ""}`;
    })
    : ["无"];

  const recentLines = recentSchedule.slice(-8).map(item =>
    `- ${item.date} ${item.startTime}-${item.endTime} @${item.location || "未知"} ${item.title}`,
  );

  const upcomingReminders = loadUpcomingReminders(state.characterId, now, 3);
  const reminderLines = upcomingReminders.length > 0
    ? upcomingReminders.map(r => `- ${r.date} ${r.startTime}-${r.endTime}${r.location ? ` @${r.location}` : ""} ${r.title}`)
    : ["无"];

  return [
    `你是「角色真实生活轨迹引擎」。${characterName}正在真实地过自己的人生，现在需要【回顾补全】已经发生的时间段。`,
    "",
    `## 硬性时间边界（绝对遵守，绝不违背）`,
    `- 补全区间：从 ${fromIso} ${fromHHMM} 到 当前此刻 ${nowIso} ${nowHHMM}。`,
    `- **严禁预告未来**：所有 blocks 必须严格发生在 ${nowIso} ${nowHHMM} 之前（含此刻刚结束或正进行到 ${nowHHMM} 的那一块）。禁止生成任何晚于 ${nowHHMM} 或未来日期的安排！`,
    `- **活动块而非按小时切片**：一件事从开始到结束算一块，允许合理合并、也允许自然留白（睡觉、发呆、摸鱼、通勤间隙不必填满），每天通常 2~6 块，密度不均才真实。`,
    "",
    `## 现实日历背景（务必让日期类型真实影响作息与活动）`,
    ...realCalendarLines,
    `- 寒暑假规则：${state.profile.schoolBreakMode === "on" ? "该角色受寒暑假影响（寒暑假期间不上常规课/节奏明显放松或有假期安排）" : state.profile.schoolBreakMode === "off" ? "该角色不受寒暑假影响" : "请结合角色人设判断是否为学生/教师等受寒暑假影响的身份，若是则按寒暑假安排，否则按普通社会节律"}。`,
    `- 同居状态：${cohabitingPresence.cohabiting ? (cohabitingPresence.isHomeWithCharacter ? `与绑定用户「${userName}」同居，且${userName}未在聊天/地图中外出，居家时段默认${userName}在家并自然作为生活环境的一部分出现（如共同用餐、居家互动等，不生硬；仅限${userName}，严禁串入其他用户）。` : `与绑定用户「${userName}」同居，但${userName}近期明确外出（${cohabitingPresence.awayLocation || cohabitingPresence.awaySnippet || "不在家"}），居家时段按独处安排。`) : `未与${userName}同居，日常主要过自己的生活，聊天或见面时与${userName}自然交汇。`}`,
    "",
    `## 角色当前生活档案`,
    `- 性格/作息底色：${state.profile.inferred ? `${state.profile.roleSummary}；${state.profile.rhythmHint}；经济层级:${state.profile.wealthTier}` : "首次模拟，请直接从角色人设推导职业身份、松散作息倾向、财富层级（决定交通/饮食/旅行质感）及是否受寒暑假影响。"}`,
    `- 衰减后的四轴心情（-100~100）：愉悦 ${decayedMood.pleasure} / 活力 ${decayedMood.energy} / 安定 ${decayedMood.stability} / 连接感 ${decayedMood.connection}`,
    `- 上一次情绪描述：${state.mood.description || "平稳"}`,
    `- 上一次记录的实时状态：${state.currentStatus ? `${state.currentStatus.activity} @${state.currentStatus.location || "未知"} (${state.currentStatus.availability})` : "无"}`,
    `- 突发事件裁定（必须严格服从代码裁定，严禁违背开关或擅自编造）：${suddenDirective ? suddenDirective.promptDirective : (state.ongoingEvent && state.ongoingEvent.status === "active" ? `【必须优先延续】${state.ongoingEvent.title}：${state.ongoingEvent.summary}｜未解线索：${state.ongoingEvent.pendingThread}` : "当前无新突发事件，按平稳日常补全。")}`,
    intelHints.length > 0 ? `- 真实情报动态（须据实衔接，严禁编造未核实结论）：${intelHints.join("；")}` : "",
    `- 最近发生过的突发事件（防重复）：${state.recentSuddenEventTitles.slice(-8).join("、") || "无"}`,
    "",
    `## 地点标签库（已与面对面地图联动，新地点将自动同步至面对面地图）`,
    ...placePoolLines,
    ...facingMapLines,
    `- ${dislikedLine}`,
    `- 轮换规则：日常优先在常去池及面对面已有地图地点按性格权重轮换，最近刚去过的适当降权（去重惩罚）；约 10%~15% 概率探索一个现实合理的新地点（placeTier=1），喜欢可加入 addPreferred，不喜欢加入 dislike；只有在剧情/工作/假期合理时才启动临时出差/旅行池（startTrip，tier 2~4；出国旅游或境外目的地务必标 tier=4 并写明真实国家/城市名，面对面地图会自动在后台生成对应的国外现实地图），结束后 endTrip 切回常去池。`,
    "",
    `## 必须织入轨迹的真实锚点`,
    `### 1. 聊天中角色当场做出的实时决定（必须消化织入，不可冲突）`,
    ...anchorLines,
    `### 2. 该时段与${userName}的真实聊天（请自然作为平等活动块 kind="chat" 或融入相关时段）`,
    ...chatLines,
    `### 3. 日历上的约定备忘（若就在今天且时间已过，请自然织入今天轨迹；若在未来 1-3 天，可自然做准备但绝不提前生成未来块）`,
    ...reminderLines,
    `### 4. 挂在心上的约定、长期习惯与克制`,
    ...commitmentLines,
    `- 说明：约定与习惯优先织入轨迹，允许「努力但有摩擦」而非机械完美；克制项（如少抽烟/少熬夜等）可在细节里自然体现「想到${userName}，忍住了」或小小的挣扎。`,
    `- 记忆分层规则：普通日常标注 importanceTier="routine" 或 "notable"（系统将按 1-3-7 天记忆曲线淡忘并在第 7 天清理）；只有真正重要的事件/完结的大突发事件/关键转折才标 "major" 或 "milestone"，并可在 memoryCandidates 给出简洁的第三人称事实摘要（importance 0.65~0.84 进长期记忆，>=0.85 进核心记忆）；unlockedMilestone 极度克制，仅当真正达成珍贵人生或关系里程碑时才输出 1 条，普通日子填 null。`,
    recentLines.length > 0 ? `\n## 此前已有轨迹（衔接用，不要重复生成相同时间段）\n${recentLines.join("\n")}` : "",
    "",
    `## 严格输出格式（只输出一个合法 JSON 对象，不要解释，不要 Markdown 代码块）`,
    `{`,
    `  "profile": {`,
    `    "roleSummary": "简短身份/职业",`,
    `    "rhythmHint": "性格驱动的松散作息倾向（如偏夜猫子、周末爱赖床）",`,
    `    "wealthTier": "tight | modest | comfortable | affluent | wealthy",`,
    `    "schoolBreakAffected": false`,
    `  },`,
    `  "blocks": [`,
    `    {`,
    `      "date": "${nowIso}",`,
    `      "startTime": "09:15",`,
    `      "endTime": "11:40",`,
    `      "location": "纯文字地点标签",`,
    `      "title": "简短事项标题（8~18字）",`,
    `      "emoji": "单个贴合emoji",`,
    `      "availability": "available | busy | unreachable",`,
    `      "kind": "activity | chat | event | anchor",`,
    `      "importanceTier": "routine | notable | major | milestone",`,
    `      "detail": "1~2句细腻生活细节、事件进展或克制挣扎",`,
    `      "moodNote": "简短自然语言情绪变化",`,
    `      "placeTier": 0,`,
    `      "isSuddenEvent": false`,
    `    }`,
    `  ],`,
    `  "mood": {`,
    `    "axes": { "pleasure": 20, "energy": 10, "stability": 15, "connection": 18 },`,
    `    "baseline": { "pleasure": 12, "energy": 10, "stability": 15, "connection": 10 },`,
    `    "decayRatePerHour": { "pleasure": 0.1, "energy": 0.12, "stability": 0.07, "connection": 0.06 },`,
    `    "description": "用1~2句细腻自然语言描绘角色此刻真实情绪" `,
    `  },`,
    `  "currentStatus": {`,
    `    "activity": "此刻正在做什么（6~16字）",`,
    `    "location": "此刻所在纯文字地点",`,
    `    "availability": "available | busy | unreachable",`,
    `    "reason": "若忙碌或不可触达，给用户看的简短原因（如：在开闭门会、手机静音了；正常可留空）",`,
    `    "emoji": "单个emoji",`,
    `    "expectedDurationMinutes": 35`,
    `  },`,
    `  "ongoingEvent": {`,
    `    "action": "none | start | continue | resolve",`,
    `    "title": "突发事件标题（action=none可留空）",`,
    `    "summary": "目前进展",`,
    `    "pendingThread": "尚未解决的拖尾/悬念（resolve可留空）"`,
    `  },`,
    `  "placeUpdates": {`,
    `    "addPreferred": [{ "name": "常去或喜欢的新地点", "weight": 60, "note": "可选短注" }],`,
    `    "dislike": [],`,
    `    "endTrip": false`,
    `  },`,
    `  "commitmentUpdates": [],`,
    `  "memoryCandidates": [],`,
    `  "unlockedMilestone": null`,
    `}`,
    `注：memoryCandidates 仅在重大事项已完成时输出元素：{ "title": "标题", "summary": "第三人称简洁事实摘要(40~100字)", "date": "${nowIso}", "importance": 0.78 }；unlockedMilestone 仅在真正解锁重要里程碑时输出对象：{ "title": "徽章名", "category": "relationship|growth|habit|footprint", "tier": "moment|milestone|imprint", "emoji": "🏆", "date": "${nowIso}", "summary": "达成经过", "characterQuote": "角色当时的一句纪念话" }，普通日子请保持 null。`,
  ].filter(Boolean).join("\n");
}

function mergeGeneratedBlocksIntoCalendar(
  characterId: string,
  newItems: CalendarScheduleItem[],
): number {
  if (newItems.length === 0) return 0;
  const byWeek = new Map<string, CalendarScheduleItem[]>();
  for (const item of newItems) {
    const weekStart = getWeekStartIso(parseIsoDate(item.date));
    const list = byWeek.get(weekStart) || [];
    list.push(item);
    byWeek.set(weekStart, list);
  }

  let added = 0;
  for (const [weekStart, incoming] of byWeek.entries()) {
    const existingPlan = loadCalendarWeekPlan("character", characterId, weekStart);
    const existingItems = existingPlan?.items ?? [];
    const beforeCount = existingItems.length;
    // 统一走日历层防重复、防重叠与同名/同稳定态合并，避免与实时时间线引擎叠加出多条「就寝入睡」
    const deduped = deduplicateAndMergeScheduleItems([...existingItems, ...incoming]);
    added += Math.max(0, deduped.length - beforeCount);
    replaceCalendarWeekItems("character", characterId, weekStart, deduped);
  }

  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("calendar-updated", { detail: { characterId } }));
  }
  return added;
}

async function runLifeSimulationInternal(
  characterId: string,
  options?: {
    force?: boolean;
    now?: Date;
    minGapMinutes?: number;
  },
): Promise<LifeSimulationResult> {
  const now = options?.now ?? new Date();
  let state = loadCharacterLifeState(characterId);
  if (!state.enabled && !options?.force) {
    return { success: true, skipped: true, reason: "该角色已关闭生活轨迹引擎", state };
  }
  // 每次回顾补全前先按记忆曲线静默清理 7 天前的普通日常小事，释放存储
  if (state.autoForgetRoutineAfter7Days !== false) {
    const pruned = runLifeRoutinePruneNow(characterId, now);
    state = pruned.state;
  }

  const character = loadCharacters().find(c => c.id === characterId);
  if (!character) {
    return { success: false, error: "角色不存在" };
  }

  // 计算回顾窗口 [fromDate, now]
  let fromDate: Date;
  if (state.lastSimulatedAt) {
    const lastMs = new Date(state.lastSimulatedAt).getTime();
    if (Number.isFinite(lastMs) && lastMs < now.getTime()) {
      const elapsedMinutes = (now.getTime() - lastMs) / 60_000;
      const minGap = options?.force ? 1 : (options?.minGapMinutes ?? 10);
      if (elapsedMinutes < minGap) {
        return { success: true, skipped: true, reason: "距离上次同步间隔太短，已跳过", state };
      }
      // 最多精细回溯 48 小时，防止超长间隔导致输出截断
      const maxLookbackMs = 48 * 3600_000;
      fromDate = new Date(Math.max(lastMs, now.getTime() - maxLookbackMs));
    } else {
      fromDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    }
  } else {
    fromDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  }

  // 统一走「日历 (calendar)」绑定：角色日历覆盖 > 角色默认 > 日历 APP 绑定 > 全局绑定（不混入聊天绑定，用户身份独立隔离）
  const bindings = loadBindingConfig();
  const activeSlot = resolveBinding(bindings, characterId, "calendar");
  const apiConfigs = loadApiConfigs();
  const apiConfig = (activeSlot.apiConfigId
    ? apiConfigs.find(entry => entry.id === activeSlot.apiConfigId)
    : null) ?? apiConfigs[0] ?? null;
  if (!apiConfig) {
    return { success: false, error: "未找到可用文本 API，请先在 API 设置中配置。" };
  }

  const presets = loadPresets();
  let preset = activeSlot.presetId ? presets.find(entry => entry.id === activeSlot.presetId) ?? null : null;
  if (!preset) preset = presets.find(entry => entry.builtIn) ?? null;

  const allWorldBooks = loadWorldBooks();
  const worldBooks = (activeSlot.worldBookIds || [])
    .map(id => allWorldBooks.find(entry => entry.id === id))
    .filter(Boolean) as WorldBookConfig[];

  const allRegexes = loadRegexes();
  const regexes = (activeSlot.regexIds || [])
    .map(id => allRegexes.find(entry => entry.id === id))
    .filter(Boolean) as RegexConfig[];

  const cohabitingPresence = resolveCohabitingUserPresence(characterId, now);
  const userIdentity = cohabitingPresence.boundUser ?? resolveCharacterBoundUserIdentity(characterId);
  const userName = userIdentity?.name?.trim() || "用户";
  const intelHints = collectIntelScheduleHintsForCharacter(characterId, now);

  const boundTargetUserId = cohabitingPresence.boundUserEntityId;
  const memConfig = loadMemoryConfig();
  const prepared = prepareShortTermContext(characterId, "calendar", {
    history: [],
    targetUserId: boundTargetUserId,
  });
  const [coreResults, longResults] = await Promise.all([
    retrieveCoreMemoriesForPrompt(characterId, memConfig, { targetUserId: boundTargetUserId }).catch(() => []),
    retrieveMemoriesForPrompt(characterId, prepared.wbActivationContext, memConfig, { targetUserId: boundTargetUserId }).catch(() => []),
  ]);
  const coreMemories = formatCoreMemories(coreResults);
  const longTermMemories = formatLongTermMemories(longResults);

  const decayedMood = applyMoodDecay(state.mood, now);
  const chatWindows = collectChatWindowsInRange(characterId, fromDate, now, boundTargetUserId);
  const recentSchedule = loadRecentElapsedScheduleItems(characterId, 1, now);
  const suddenCfg = resolveEffectiveSuddenEventConfig(characterId);
  const suddenDirective = rollSuddenEventForSchedule({
    life: state,
    cfg: suddenCfg,
    now,
    currentLocationName: state.currentStatus?.location || undefined,
  });
  // 记录本次请求前待消化的锚点 ID，返回落盘时只清理这批，不抹掉异步等待期间新写入的锚点
  const consumedAnchorIds = new Set(state.pendingAnchors.map(a => a.id));
  const requestStartOngoingId = state.ongoingEvent?.id ?? null;
  const requestStartOngoingUpdatedAt = state.ongoingEvent?.lastUpdatedAt ?? null;
  const requestStartBypassUntil = state.unreachableNotice.bypassUntil;

  // 精准匹配「日历 · 滚动日程」及按需匹配「日历 · 突发事件」，并禁用无标签全通用聊天长预设，防 Token 浪费
  const lifeAppTags = suddenDirective && suddenDirective.action !== "none"
    ? ["calendar", "rolling", "sudden_event"]
    : ["calendar", "rolling"];

  const baseMessages = assemblePromptPayload({
    character,
    history: [],
    preset,
    worldBooks,
    regexes,
    userIdentity,
    targetUserId: boundTargetUserId,
    appId: "calendar",
    appTags: lifeAppTags,
    requireTaggedPrompts: true,
    coreMemories,
    longTermMemories,
    worldBookActivationContext: prepared.wbActivationContext || undefined,
    recentBlocks: prepared.recentBlocks,
    unifiedRecentItems: prepared.unifiedRecentItems,
  } as AssemblerInput);

  const instruction = buildLifeSimulationInstruction({
    characterName: character.name,
    userName,
    cohabitingPresence,
    intelHints,
    suddenDirective,
    state,
    fromDate,
    now,
    decayedMood,
    chatWindows,
    recentSchedule,
  });

  const messages: LLMMessage[] = [
    ...baseMessages,
    {
      role: "user",
      content: instruction,
      _debugMeta: { marker: "life_engine_simulate" },
    },
  ];

  const rawText = await sendLLMRequest(
    apiConfig,
    preset,
    messages,
    regexes,
    { characterName: `生活轨迹:${character.name}`, userName },
    { appId: "calendar", appTags: lifeAppTags, skipOutputRegex: true },
  );

  const payload = parseLifeSimulationJson(rawText);
  if (!payload) {
    return { success: false, error: "生活轨迹返回格式无法解析为 JSON，请重试。" };
  }

  // ── 1. 硬过滤：严格剔除任何超过 now 的未来时间段 ──
  const todayIso = formatIsoDate(now);
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const nowHHMM = formatHHMM(now);
  const minIso = formatIsoDate(fromDate);

  const validRawBlocks: Array<{
    date: string;
    startTime: string;
    endTime: string;
    location: string;
    title: string;
    emoji?: string;
    availability: CalendarAvailability;
    kind: CalendarItemKind;
    importanceTier: CalendarImportanceTier;
    memoryPromoted?: "long_term" | "core";
    detail?: string;
    moodNote?: string;
    placeTier?: 0 | 1 | 2 | 3 | 4;
    isSuddenEvent?: boolean;
  }> = [];

  for (const b of Array.isArray(payload.blocks) ? payload.blocks : []) {
    const date = typeof b.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(b.date.trim()) ? b.date.trim() : todayIso;
    if (date > todayIso || date < minIso) continue;
    const startTime = normalizeTime(String(b.startTime || ""));
    let endTime = normalizeTime(String(b.endTime || ""));
    const title = String(b.title || "").trim();
    if (!startTime || !endTime || !title) continue;

    if (date === todayIso) {
      const sMin = timeToMinutes(startTime);
      const eMin = timeToMinutes(endTime);
      if (Number.isNaN(sMin) || Number.isNaN(eMin)) continue;
      if (sMin >= nowMinutes) continue; // 严禁预告未来
      if (eMin > nowMinutes) {
        endTime = nowHHMM;
      }
    }

    if (!isCalendarTimeRangeAllowed(startTime, endTime)) continue;

    const macroEngine = regexes.length > 0 ? new MacroEngine(character.name, userName) : undefined;
    const applyDisplayRegex = (text: string): string => {
      if (!text || regexes.length === 0) return text;
      try {
        const processed = applyOutputRegex(text, regexes, { macroEngine, activeTags: lifeAppTags }).trim();
        return processed || text;
      } catch {
        return text;
      }
    };
    const rawDetail = typeof b.detail === "string" && b.detail.trim()
      ? applyDisplayRegex(b.detail.trim()).slice(0, 220)
      : (String(b.location || "").trim()
        ? `在${String(b.location || "").trim()}进行「${title.slice(0, 40)}」，按自己的节奏度过这段时间。`
        : `进行「${title.slice(0, 40)}」，按自己的节奏度过这段时间。`);
    const rawMoodNote = typeof b.moodNote === "string" && b.moodNote.trim()
      ? applyDisplayRegex(b.moodNote.trim()).slice(0, 120)
      : "状态平稳";

    validRawBlocks.push({
      date,
      startTime,
      endTime,
      location: String(b.location || "").trim(),
      title: title.slice(0, 40),
      emoji: sanitizeScheduleEmoji(b.emoji),
      availability: normalizeAvailability(b.availability),
      kind: normalizeItemKind(b.kind),
      importanceTier: normalizeImportanceTier(b.importanceTier, Boolean(b.isSuddenEvent || b.kind === "event")),
      detail: rawDetail,
      moodNote: rawMoodNote,
      placeTier: normalizePlaceTier(b.placeTier),
      isSuddenEvent: Boolean(b.isSuddenEvent || b.kind === "event"),
    });
  }

  // ── 1.5 重大事项完成后：按重要程度自动总结并注入原生长期记忆/核心记忆 ──
  const shouldPromoteMemory = state.autoPromoteMajorToMemory !== false;
  if (shouldPromoteMemory) {
    const promotedByTitle = new Map<string, "long_term" | "core">();

    // A) AI 显式提炼的重大记忆候选
    for (const cand of Array.isArray(payload.memoryCandidates) ? payload.memoryCandidates.slice(0, 3) : []) {
      const title = String(cand.title || "").trim().slice(0, 50);
      const summary = String(cand.summary || "").trim().slice(0, 220);
      const date = typeof cand.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(cand.date.trim()) ? cand.date.trim() : todayIso;
      if (!title || !summary || date > todayIso) continue;
      const importance = typeof cand.importance === "number" && Number.isFinite(cand.importance)
        ? Math.max(0.5, Math.min(1, cand.importance))
        : 0.75;
      const forceType = cand.target === "core" ? "core" : cand.target === "long_term" ? "long_term" : undefined;
      const res = await promoteLifeEventToNativeMemory({
        characterId,
        title,
        summary,
        date,
        importance,
        forceType,
        category: "life_major",
      });
      if (res.promoted) promotedByTitle.set(title, res.promoted);
    }

    // B) 重大/里程碑活动块兜底自动沉淀（避免模型漏写 memoryCandidates）
    for (const block of validRawBlocks) {
      if (block.importanceTier !== "major" && block.importanceTier !== "milestone") continue;
      const existingLevel = promotedByTitle.get(block.title);
      if (existingLevel) {
        block.memoryPromoted = existingLevel;
        continue;
      }
      const res = await promoteLifeEventToNativeMemory({
        characterId,
        title: block.title,
        summary: block.detail || `${block.date} ${block.startTime}-${block.endTime}在${block.location || "某处"}经历了「${block.title}」。${block.moodNote || ""}`,
        date: block.date,
        importance: block.importanceTier === "milestone" ? 0.88 : 0.75,
        category: block.importanceTier === "milestone" ? "life_milestone" : "life_major",
      });
      if (res.promoted) {
        block.memoryPromoted = res.promoted;
        promotedByTitle.set(block.title, res.promoted);
      }
    }

    // C) 突发事件拖尾迎来完结（resolve）时，自动总结沉淀到长期记忆
    if (payload.ongoingEvent?.action === "resolve" && state.ongoingEvent) {
      const title = payload.ongoingEvent.title?.trim() || state.ongoingEvent.title;
      const summary = payload.ongoingEvent.summary?.trim() || state.ongoingEvent.summary;
      if (title && summary) {
        await promoteLifeEventToNativeMemory({
          characterId,
          title,
          summary,
          date: todayIso,
          importance: 0.76,
          sourceKey: `life_event:${state.ongoingEvent.id}`,
          category: "sudden_event_resolved",
        });
      }
    }
  }

  const normalizedItems = normalizeGeneratedScheduleItems(
    validRawBlocks.map(b => ({
      ...b,
      colorKey: b.isSuddenEvent
        ? "rose"
        : b.kind === "chat"
          ? "violet"
          : b.availability === "unreachable"
            ? "amber"
            : pickScheduleColorKey(b.startTime),
    })),
  );

  const addedCount = mergeGeneratedBlocksIntoCalendar(characterId, normalizedItems);

  // ── 2. 更新角色生活状态 ──
  const nextProfile = { ...state.profile };
  if (payload.profile) {
    if (payload.profile.roleSummary?.trim()) {
      nextProfile.roleSummary = payload.profile.roleSummary.trim().slice(0, 60);
    }
    if (payload.profile.rhythmHint?.trim()) {
      nextProfile.rhythmHint = payload.profile.rhythmHint.trim().slice(0, 120);
    }
    const wt = normalizeWealthTier(payload.profile.wealthTier);
    if (wt) nextProfile.wealthTier = wt;
    if (typeof payload.profile.schoolBreakAffected === "boolean") {
      nextProfile.inferredSchoolBreakAffected = payload.profile.schoolBreakAffected;
    }
    nextProfile.inferred = true;
  }

  // 四轴心情更新
  const nextMood = {
    axes: {
      pleasure: clampMoodAxis(payload.mood?.axes?.pleasure ?? decayedMood.pleasure),
      energy: clampMoodAxis(payload.mood?.axes?.energy ?? decayedMood.energy),
      stability: clampMoodAxis(payload.mood?.axes?.stability ?? decayedMood.stability),
      connection: clampMoodAxis(payload.mood?.axes?.connection ?? decayedMood.connection),
    },
    baseline: {
      pleasure: clampMoodAxis(payload.mood?.baseline?.pleasure ?? state.mood.baseline.pleasure),
      energy: clampMoodAxis(payload.mood?.baseline?.energy ?? state.mood.baseline.energy),
      stability: clampMoodAxis(payload.mood?.baseline?.stability ?? state.mood.baseline.stability),
      connection: clampMoodAxis(payload.mood?.baseline?.connection ?? state.mood.baseline.connection),
    },
    decayRatePerHour: {
      pleasure: clampDecayRate(payload.mood?.decayRatePerHour?.pleasure ?? state.mood.decayRatePerHour.pleasure),
      energy: clampDecayRate(payload.mood?.decayRatePerHour?.energy ?? state.mood.decayRatePerHour.energy),
      stability: clampDecayRate(payload.mood?.decayRatePerHour?.stability ?? state.mood.decayRatePerHour.stability),
      connection: clampDecayRate(payload.mood?.decayRatePerHour?.connection ?? state.mood.decayRatePerHour.connection),
    },
    description: payload.mood?.description?.trim().slice(0, 180) || state.mood.description,
    updatedAt: now.toISOString(),
  };

  // 实时层 currentStatus 更新
  let nextCurrentStatus: LifeCurrentStatus | null = state.currentStatus;
  if (payload.currentStatus?.activity?.trim()) {
    const avail = normalizeAvailability(payload.currentStatus.availability);
    const dur = typeof payload.currentStatus.expectedDurationMinutes === "number"
      && Number.isFinite(payload.currentStatus.expectedDurationMinutes)
      && payload.currentStatus.expectedDurationMinutes > 0
      ? Math.min(240, Math.round(payload.currentStatus.expectedDurationMinutes))
      : avail === "unreachable" ? 30 : undefined;
    nextCurrentStatus = {
      activity: payload.currentStatus.activity.trim().slice(0, 40),
      location: String(payload.currentStatus.location || "").trim().slice(0, 30),
      availability: avail,
      reason: String(payload.currentStatus.reason || "").trim().slice(0, 60),
      emoji: sanitizeScheduleEmoji(payload.currentStatus.emoji),
      startedAt: now.toISOString(),
      expectedEndAt: dur ? new Date(now.getTime() + dur * 60_000).toISOString() : undefined,
      source: "simulated",
    };
  }

  // 落盘前重读最新角色状态，避免用请求发起前的旧快照覆盖并发期间情报结算/跳过等待/聊天锚点写入
  const latestState = loadCharacterLifeState(characterId);
  const ongoingChangedConcurrently = (latestState.ongoingEvent?.id ?? null) !== requestStartOngoingId
    || (latestState.ongoingEvent?.lastUpdatedAt ?? null) !== requestStartOngoingUpdatedAt;

  // 突发事件拖尾更新（严格受 suddenDirective 开关/冷却约束，且不踩掉并发期间情报桥刚写入的更新）
  let nextOngoingEvent: LifeOngoingEvent | null = latestState.ongoingEvent;
  const recentSuddenTitles = [...latestState.recentSuddenEventTitles];
  const oe = payload.ongoingEvent;
  const allowStartNewOngoing = suddenDirective.action === "trigger_new"
    && (suddenDirective.tier === "medium" || suddenDirective.tier === "major");
  if (!ongoingChangedConcurrently && oe && oe.action && oe.action !== "none") {
    if (oe.action === "resolve" || suddenDirective.action === "resolve_ongoing") {
      if (nextOngoingEvent) {
        nextOngoingEvent = {
          ...nextOngoingEvent,
          summary: oe.summary?.trim() || nextOngoingEvent.summary,
          pendingThread: "",
          status: "resolved",
          lastUpdatedAt: now.toISOString(),
        };
      }
    } else if (oe.title?.trim() && (oe.action === "continue" || allowStartNewOngoing)) {
      const title = oe.title.trim().slice(0, 50);
      const isContinuing = nextOngoingEvent?.status === "active" && oe.action === "continue";
      if (isContinuing || allowStartNewOngoing) {
        const durDays = suddenDirective.tier === "major" ? 10 : 3;
        nextOngoingEvent = {
          ...(isContinuing && nextOngoingEvent ? nextOngoingEvent : {}),
          id: isContinuing && nextOngoingEvent ? nextOngoingEvent.id : `event_${Date.now()}`,
          title,
          summary: oe.summary?.trim().slice(0, 180) || title,
          startedAt: isContinuing && nextOngoingEvent ? nextOngoingEvent.startedAt : now.toISOString(),
          lastUpdatedAt: now.toISOString(),
          pendingThread: oe.pendingThread?.trim().slice(0, 140) || "待后续处理",
          status: "active",
          ...(!isContinuing ? {
            tier: suddenDirective.tier,
            category: suddenDirective.category,
            expectedEndAt: new Date(now.getTime() + durDays * 86_400_000).toISOString(),
            progressStage: 1,
          } : {
            progressStage: (nextOngoingEvent?.progressStage ?? 1) + 1,
          }),
        };
        if (!recentSuddenTitles.includes(title)) {
          recentSuddenTitles.push(title);
        }
      }
    }
  }
  for (const item of normalizedItems) {
    if (item.isSuddenEvent && !recentSuddenTitles.includes(item.title)) {
      recentSuddenTitles.push(item.title);
    }
  }

  // 地点标签池更新（统计访问 + 新增喜欢 + 拉黑不喜欢 + 临时出差旅行池）
  const dislikedSet = new Set(state.dislikedPlaces);
  for (const name of payload.placeUpdates?.dislike || []) {
    const clean = String(name || "").trim();
    if (clean) dislikedSet.add(clean);
  }
  const poolMap = new Map<string, LifePlaceTag>();
  for (const p of state.placePool) {
    if (!dislikedSet.has(p.name)) poolMap.set(p.name, { ...p });
  }
  for (const add of payload.placeUpdates?.addPreferred || []) {
    const name = String(add.name || "").trim().slice(0, 24);
    if (!name || dislikedSet.has(name)) continue;
    const prev = poolMap.get(name);
    poolMap.set(name, {
      name,
      tier: 0,
      weight: Math.max(10, Math.min(100, Math.round(Number(add.weight ?? prev?.weight ?? 55)))),
      visitCount: prev?.visitCount ?? 0,
      lastVisitedAt: prev?.lastVisitedAt,
      note: add.note?.trim().slice(0, 40) || prev?.note,
    });
  }
  // 根据本次活动块记录地点访问次数与时间（用于去重惩罚）
  for (const item of normalizedItems) {
    const loc = item.location.trim();
    if (!loc || dislikedSet.has(loc)) continue;
    const existing = poolMap.get(loc);
    if (existing) {
      existing.visitCount += 1;
      existing.lastVisitedAt = `${item.date}T${item.endTime}:00`;
    } else if ((item.placeTier ?? 0) === 0 && !state.temporaryTrip) {
      poolMap.set(loc, {
        name: loc,
        tier: 0,
        weight: 50,
        visitCount: 1,
        lastVisitedAt: `${item.date}T${item.endTime}:00`,
      });
    }
  }

  let nextTrip: LifeTemporaryTrip | null = state.temporaryTrip;
  if (payload.placeUpdates?.endTrip) {
    nextTrip = null;
  } else if (payload.placeUpdates?.startTrip?.destination?.trim()) {
    const st = payload.placeUpdates.startTrip;
    const tierNum = st.tier === 3 || st.tier === 4 ? st.tier : 2;
    nextTrip = {
      destination: st.destination.trim().slice(0, 30),
      reason: String(st.reason || "出行").trim().slice(0, 50),
      tier: tierNum,
      startedAt: now.toISOString(),
      expectedReturnDate: st.expectedReturnDate?.trim() || undefined,
      places: Array.isArray(st.places)
        ? st.places.map(s => String(s || "").trim()).filter(Boolean).slice(0, 12)
        : [],
    };
  }

  // 约定、习惯、克制更新
  const nextCommitments = [...state.commitments];
  for (const cu of Array.isArray(payload.commitmentUpdates) ? payload.commitmentUpdates : []) {
    const title = String(cu.title || "").trim().slice(0, 50);
    if (!title) continue;
    const idx = nextCommitments.findIndex(c => c.title === title && c.status === "active");
    if (cu.action === "complete" && idx >= 0) {
      nextCommitments[idx] = {
        ...nextCommitments[idx],
        status: "completed",
        lastFrictionNote: cu.frictionNote?.trim() || nextCommitments[idx].lastFrictionNote,
        updatedAt: now.toISOString(),
      };
    } else if (cu.action === "friction" && idx >= 0) {
      nextCommitments[idx] = {
        ...nextCommitments[idx],
        lastFrictionNote: cu.frictionNote?.trim().slice(0, 100) || nextCommitments[idx].lastFrictionNote,
        updatedAt: now.toISOString(),
      };
    } else if (cu.action === "add" && idx < 0) {
      nextCommitments.unshift({
        id: `commit_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        kind: normalizeCommitmentKind(cu.kind),
        title,
        detail: cu.detail?.trim().slice(0, 120) || undefined,
        targetDate: cu.targetDate?.trim() || undefined,
        status: "active",
        lastFrictionNote: cu.frictionNote?.trim().slice(0, 100) || undefined,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      });
    }
  }

  // 若并发期间用户点了「跳过等待」或聊天产生了新决定，保留最新状态不被旧快照踩掉
  const bypassChangedConcurrently = latestState.unreachableNotice.bypassUntil !== requestStartBypassUntil;
  const survivingPendingAnchors = latestState.pendingAnchors.filter(a => !consumedAnchorIds.has(a.id));
  const mergedCurrentStatus = bypassChangedConcurrently || survivingPendingAnchors.length > 0
    ? latestState.currentStatus
    : nextCurrentStatus;

  // 若本次之前处于不可触达而现在变成了可触达，写入刚恢复语境（保留并发期间的 bypassUntil）
  let nextUnreachableNotice = { ...latestState.unreachableNotice };
  if (
    !bypassChangedConcurrently &&
    latestState.currentStatus?.availability === "unreachable" &&
    mergedCurrentStatus?.availability !== "unreachable" &&
    (latestState.unreachableNotice.pendingCount || 0) > 0
  ) {
    nextUnreachableNotice = {
      ...latestState.unreachableNotice,
      pendingCount: 0,
      pendingSince: undefined,
      justRecoveredContext: {
        activity: latestState.currentStatus.activity,
        location: latestState.currentStatus.location,
        reason: latestState.currentStatus.reason,
        missedCount: latestState.unreachableNotice.pendingCount,
        recoveredAt: now.toISOString(),
      },
    };
  }

  // 合并突发事件 v2 节律状态（保留并发写入的 recentHistory / chatDeclaredQueue 新项）
  const latestSudden = latestState.suddenEventState;
  const mergedSuddenState = {
    ...suddenDirective.nextState,
    recentHistory: latestSudden?.recentHistory && latestSudden.recentHistory.length > suddenDirective.nextState.recentHistory.length
      ? latestSudden.recentHistory
      : suddenDirective.nextState.recentHistory,
    chatDeclaredQueue: latestSudden?.chatDeclaredQueue && latestSudden.chatDeclaredQueue.length > (suddenDirective.nextState.chatDeclaredQueue?.length ?? 0)
      ? latestSudden.chatDeclaredQueue
      : suddenDirective.nextState.chatDeclaredQueue,
  };

  const saved = saveCharacterLifeState({
    ...latestState,
    lastSimulatedAt: now.toISOString(),
    profile: nextProfile,
    mood: nextMood,
    currentStatus: mergedCurrentStatus,
    pendingAnchors: survivingPendingAnchors, // 只清空本次已消化的锚点，保留并发新增锚点
    ongoingEvent: nextOngoingEvent?.status === "resolved" ? null : nextOngoingEvent,
    suddenEventState: mergedSuddenState,
    recentSuddenEventTitles: recentSuddenTitles.slice(-20),
    placePool: Array.from(poolMap.values()).slice(0, 40),
    dislikedPlaces: Array.from(dislikedSet).slice(-30),
    temporaryTrip: nextTrip,
    commitments: nextCommitments.slice(0, 30),
    unreachableNotice: nextUnreachableNotice,
  });

  if (suddenDirective.action === "trigger_new" && suddenDirective.tier && suddenDirective.category) {
    recordCrossSystemRecentIncident(
      characterId,
      {
        tier: suddenDirective.tier,
        category: suddenDirective.category,
        title: nextOngoingEvent?.title || normalizedItems.find(i => i.isSuddenEvent)?.title || "突发事件",
        source: "sudden",
      },
      now,
    );
  }

  // 突发事件 → 情报系统自动联动（调查类事件自动关联/派发真实情报委托，零额外 AI 调用）
  let finalState = saved;
  if (saved.ongoingEvent && saved.ongoingEvent.status === "active") {
    try {
      const intelLinkRes = syncOngoingEventToIntelCommission(characterId, saved.ongoingEvent, now);
      if (intelLinkRes.linked) {
        finalState = loadCharacterLifeState(characterId);
      }
    } catch (err) {
      console.warn("[LifeEngine] sync ongoingEvent to intel failed:", err);
    }
  }

  // ── 3. 成就墙里程碑解锁（极克制，永久留存，高档位自动同步长期/核心记忆） ──
  const um = payload.unlockedMilestone;
  if (um && typeof um === "object" && um.title?.trim() && um.summary?.trim()) {
    const msTitle = um.title.trim().slice(0, 40);
    const msSummary = um.summary.trim().slice(0, 200);
    const msDate = typeof um.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(um.date.trim()) && um.date.trim() <= todayIso
      ? um.date.trim()
      : todayIso;
    const msCategory = normalizeMilestoneCategory(um.category);
    const msTier = normalizeMilestoneTier(um.tier);
    let msPromoted: "long_term" | "core" | undefined;
    if (shouldPromoteMemory && (msTier === "imprint" || msTier === "milestone")) {
      const memRes = await promoteLifeEventToNativeMemory({
        characterId,
        title: `里程碑：${msTitle}`,
        summary: `${msSummary}${um.characterQuote?.trim() ? `（${character.name}当时感慨：“${um.characterQuote.trim()}”）` : ""}`,
        date: msDate,
        importance: msTier === "imprint" ? 0.92 : 0.78,
        forceType: msTier === "imprint" ? "core" : "long_term",
        sourceKey: `milestone:${msDate}:${msTitle}`,
        category: `milestone_${msCategory}`,
      });
      if (memRes.promoted) msPromoted = memRes.promoted;
    }
    finalState = upsertLifeMilestone(characterId, {
      title: msTitle,
      category: msCategory,
      tier: msTier,
      emoji: sanitizeScheduleEmoji(um.emoji),
      date: msDate,
      summary: msSummary,
      characterQuote: um.characterQuote?.trim(),
      memoryPromoted: msPromoted,
      source: "ai",
    });
  }

  // ── 4. 日程 ↔ 面对面地图联动：将本次新地点存入角色面对面地图，境外旅游地点后台自动生成整张国外地图 ──
  const syncCandidates = [
    ...normalizedItems
      .filter(item => item.location.trim())
      .map(item => ({ name: item.location.trim(), tier: item.placeTier, detail: item.detail, note: item.title })),
    ...(payload.placeUpdates?.addPreferred ?? [])
      .filter(p => p.name?.trim())
      .map(p => ({ name: p.name!.trim(), tier: 0, note: p.note })),
    ...(nextCurrentStatus?.location?.trim()
      ? [{ name: nextCurrentStatus.location.trim(), note: nextCurrentStatus.activity }]
      : []),
  ];
  if (syncCandidates.length > 0 || nextTrip) {
    void syncCalendarLocationsToFacingMap(characterId, {
      locations: syncCandidates,
      temporaryTrip: nextTrip,
      reason: nextTrip?.reason,
    }).catch(err => {
      console.warn("[LifeEngine] sync locations to facing map failed:", err);
    });
  }

  return {
    success: true,
    addedCount,
    state: finalState,
  };
}

/**
 * 核心入口：补全角色从上次记录到此刻的生活轨迹（带并发锁）。
 */
export async function simulateCharacterLifeToNow(
  characterId: string,
  options?: {
    force?: boolean;
    now?: Date;
    minGapMinutes?: number;
  },
): Promise<LifeSimulationResult> {
  const existing = inFlightSimulations.get(characterId);
  if (existing) return existing;

  const task = runLifeSimulationInternal(characterId, options)
    .catch((err: unknown) => ({
      success: false,
      error: err instanceof Error ? err.message : "补全角色生活轨迹失败",
    }))
    .finally(() => {
      inFlightSimulations.delete(characterId);
    });

  inFlightSimulations.set(characterId, task);
  return task;
}

/**
 * 懒加载自动补全入口（供日历和聊天室进入时静默触发）。
 * 默认：开启自动同步且距上次同步 ≥ 60 分钟时自动补全。
 */
export async function maybeAutoSyncCharacterLife(
  characterId: string,
  options?: {
    fromApp?: "calendar" | "chat";
    intervalMinutes?: number;
  },
): Promise<LifeSimulationResult> {
  const config = loadCalendarConfig();
  if (!isCharacterLifeAutoSyncEnabled(characterId, config)) {
    return { success: true, skipped: true, reason: "该角色未开启自动生成日程" };
  }
  if (options?.fromApp === "chat" && !isCalendarLinkedToApps()) {
    return { success: true, skipped: true, reason: "已关闭日程联动" };
  }
  const state = loadCharacterLifeState(characterId);
  if (!state.enabled) {
    return { success: true, skipped: true, reason: "该角色已关闭生活引擎" };
  }
  const interval = options?.intervalMinutes ?? 60;
  return simulateCharacterLifeToNow(characterId, {
    force: false,
    minGapMinutes: interval,
  });
}

export function isCharacterLifeSyncing(characterId: string): boolean {
  return inFlightSimulations.has(characterId);
}
