// lib/world-intel-bridge.ts
// 情报系统 ↔ 日程 / 突发事件双向自动联动桥接（纯代码校验与同步，零额外 AI 调用）

import { loadCharacters } from "./character-storage";
import { makeCharEntityId, makeUserEntityId, parseEntityId } from "./entity-id";
import {
  createIntelCommission,
  listIntelExecutorCandidates,
  settleIntelCommissionsLazily,
  subscribeIntelLifecycle,
  type IntelLifecycleEvent,
} from "./intel-engine";
import { loadIntelSettings, loadIntelStore } from "./intel-storage";
import {
  INTEL_CHANNEL_LABELS,
  INTEL_GRADE_LABELS,
  type IntelChannel,
  type IntelCommission,
  type IntelEntry,
  type IntelGrade,
} from "./intel-types";
import {
  loadCharacterLifeState,
  saveCharacterLifeState,
  updateCharacterLifeState,
} from "./life-engine-storage";
import type { LifeOngoingEvent } from "./life-engine-types";
import { loadUserIdentities } from "./settings-storage";
import { recordCrossSystemRecentIncident } from "./sudden-event-engine";

const INVESTIGATION_INTENT_RE = /(?:反查|查底细|调查|摸底|派人查|托人查|暗查|暗中查|查一下|查行踪|查背景|查节点|追查|追踪|核查|查清|情报委托|查.{0,4}底细|打听.{0,6}底细|派.{1,6}查|托.{1,6}查|让.{1,6}查)/;
const NETWORK_CHANNEL_RE = /网络|黑客|节点|数据|线上|痕迹|IP|监控|电子|日志|记录|比对/i;
const LOCAL_CHANNEL_RE = /跟踪|蹲点|实地|现场|盯梢|暗访|踩点|尾随/;
const CONNECTIONS_CHANNEL_RE = /人脉|关系|打听|圈子|业内|熟人|托关系/;
const HIGH_GRADE_RE = /机密|彻底|深挖|绝密|资金链|底牌|核心内幕/;
const PUBLIC_GRADE_RE = /公开|简单查|顺便打听|基本资料/;

let bridgeInitialized = false;
let unsubscribeIntelLifecycle: (() => void) | null = null;
// 防递归标记：避免「突发事件 → 创建委托 → 生命周期钩子写回突发事件」循环触发
let syncingFromOngoingEvent = false;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function appendPendingAnchor(
  characterId: string,
  anchor: {
    activity: string;
    location?: string;
    availability?: "available" | "busy" | "unreachable";
    durationMinutes?: number;
    note?: string;
  },
  now: Date,
): void {
  const activity = anchor.activity.trim().slice(0, 48);
  if (!activity) return;
  updateCharacterLifeState(characterId, current => {
    if (!current.enabled) return current;
    // 近期去重：若已存在同标题锚点则不重复堆积
    if (current.pendingAnchors.some(a => a.activity === activity)) {
      return current;
    }
    return {
      ...current,
      pendingAnchors: [
        ...current.pendingAnchors.slice(-11),
        {
          id: `anchor_intel_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          createdAt: now.toISOString(),
          activity,
          location: anchor.location,
          availability: anchor.availability ?? "available",
          durationMinutes: anchor.durationMinutes ?? 25,
          note: anchor.note || "情报系统同步",
        },
      ],
    };
  });
}

function inferChannelFromText(text: string, fallback: IntelChannel): IntelChannel {
  if (NETWORK_CHANNEL_RE.test(text)) return "network";
  if (LOCAL_CHANNEL_RE.test(text)) return "local";
  if (CONNECTIONS_CHANNEL_RE.test(text)) return "connections";
  return fallback;
}

function inferGradeFromText(text: string): IntelGrade {
  if (HIGH_GRADE_RE.test(text)) return "high";
  if (PUBLIC_GRADE_RE.test(text)) return "public";
  return "medium";
}

function isInvestigationLikeText(text: string): boolean {
  return INVESTIGATION_INTENT_RE.test(text);
}

/**
 * 突发事件 → 情报系统（零 AI 调用）：
 * 当角色的进行中突发事件涉及「查人 / 派执行者反查某目标」时，
 * 纯代码识别目标与关系图执行者，校验冷却与资金后自动关联或生成真实情报委托。
 */
export function syncOngoingEventToIntelCommission(
  characterId: string,
  ongoingEvent: LifeOngoingEvent | null | undefined,
  now = new Date(),
): { linked: boolean; created?: boolean; commission?: IntelCommission; reason?: string } {
  if (!characterId || !ongoingEvent || ongoingEvent.status !== "active") {
    return { linked: false, reason: "no_active_event" };
  }
  const settings = loadIntelSettings();
  if (!settings.enabled) {
    return { linked: false, reason: "intel_disabled" };
  }

  const store = loadIntelStore();
  // 已关联有效委托则幂等跳过
  if (ongoingEvent.intelCommissionId) {
    const existingById = store.commissions.find(c => c.id === ongoingEvent.intelCommissionId);
    if (existingById) {
      return { linked: true, created: false, commission: existingById };
    }
  }

  const text = `${ongoingEvent.title || ""} ${ongoingEvent.summary || ""} ${ongoingEvent.pendingThread || ""}`.trim();
  if (!text || !isInvestigationLikeText(text)) {
    return { linked: false, reason: "not_investigation" };
  }

  const clientEntityId = makeCharEntityId(characterId);
  const executorCandidates = listIntelExecutorCandidates(clientEntityId);
  if (executorCandidates.length === 0) {
    return { linked: false, reason: "no_executor_candidates" };
  }

  // 收集真实世界可查实体候选（角色 + 允许查用户时的用户身份，排除委托人自身）
  type EntityCand = { entityId: string; rawId: string; name: string; kind: "character" | "user" };
  const allTargets: EntityCand[] = [];
  for (const ch of loadCharacters()) {
    const name = ch.name?.trim();
    if (!name || ch.id === characterId) continue;
    allTargets.push({ entityId: makeCharEntityId(ch.id), rawId: ch.id, name, kind: "character" });
  }
  if (settings.allowQueryUsers) {
    for (const u of loadUserIdentities()) {
      const name = u.name?.trim();
      if (!name) continue;
      allTargets.push({ entityId: makeUserEntityId(u.id), rawId: u.id, name, kind: "user" });
    }
  }

  // 在文本中筛出实际提及到的真实实体（按名称长度倒序避免短名误伤）
  const mentioned = allTargets
    .filter(item => item.name.length >= 2 && text.includes(item.name))
    .sort((a, b) => b.name.length - a.name.length);
  if (mentioned.length === 0) {
    return { linked: false, reason: "no_target_mentioned" };
  }

  const candidateByEntityId = new Map(executorCandidates.map(c => [c.entityId, c]));

  // 对提及到的实体分别按「执行者语法特征」与「查询目标语法特征」打分，准确拆分「派 A 反查 B」
  const scored = mentioned.map(item => {
    const esc = escapeRegExp(item.name);
    const isExecCand = candidateByEntityId.has(item.entityId);
    let execScore = isExecCand ? 3 : -99;
    let targetScore = 1;

    // 执行者模式：派发给侯聪 / 派侯聪 / 托侯聪 / 让侯聪 / 交给侯聪 / 委托侯聪 / 找侯聪去查
    const execPattern = new RegExp(`(?:派发给|派给|派|托|委托|交给|让|叫|找|安排)${esc}`);
    if (execPattern.test(text)) execScore += 12;

    // 目标模式：反查陆景潇 / 调查陆景潇 / 查陆景潇 / 摸底陆景潇 / 追查陆景潇 / 核查陆景潇 / 打听陆景潇
    const targetPattern = new RegExp(`(?:反查|调查|暗查|暗中查|查一下|追查|追踪|摸底|核查|查清|打听|查)${esc}`);
    if (targetPattern.test(text)) targetScore += 12;

    if (isExecCand) {
      const role = candidateByEntityId.get(item.entityId)!.role;
      if (role === "detective" || role === "underling" || role === "secretary") {
        execScore += 2;
      }
    } else {
      targetScore += 2;
    }

    return { item, isExecCand, execScore, targetScore };
  });

  // 1) 若文本明确点名了执行者，且文本中还有其他可作为目标的实体，先确定执行者
  const explicitExecCandidates = scored
    .filter(s => s.isExecCand && s.execScore >= 10)
    .sort((a, b) => b.execScore - a.execScore);

  let pickedExecutorId: string | undefined;
  let pickedTarget: EntityCand | undefined;

  if (explicitExecCandidates.length > 0 && scored.length >= 2) {
    pickedExecutorId = explicitExecCandidates[0].item.rawId;
    const remainingTargets = scored
      .filter(s => s.item.entityId !== explicitExecCandidates[0].item.entityId)
      .sort((a, b) => b.targetScore - a.targetScore);
    pickedTarget = remainingTargets[0]?.item;
  } else {
    const byTarget = [...scored].sort((a, b) => b.targetScore - a.targetScore || a.execScore - b.execScore);
    pickedTarget = byTarget[0]?.item;
    if (pickedTarget) {
      const execMentioned = scored
        .filter(s => s.isExecCand && s.item.entityId !== pickedTarget!.entityId)
        .sort((a, b) => b.execScore - a.execScore);
      pickedExecutorId = execMentioned[0]?.item.rawId;
    }
  }

  if (!pickedTarget) {
    return { linked: false, reason: "target_unresolved" };
  }

  // 检查是否已存在同委托人 + 同目标的进行中或冷却内委托：有则直接关联，不重复派发扣款
  const nowMs = now.getTime();
  const cooldownMs = settings.cooldownHours * 3_600_000;
  const existing = store.commissions.find(c =>
    c.clientEntityId === clientEntityId
    && c.targetEntityId === pickedTarget!.entityId
    && c.status !== "canceled"
    && (c.status === "in_progress" || (nowMs - Date.parse(c.createdAt)) < cooldownMs),
  );
  if (existing) {
    updateCharacterLifeState(characterId, cur => {
      if (!cur.ongoingEvent || cur.ongoingEvent.status !== "active") return cur;
      return {
        ...cur,
        ongoingEvent: {
          ...cur.ongoingEvent,
          intelCommissionId: existing.id,
          lastUpdatedAt: now.toISOString(),
        },
      };
    });
    return { linked: true, created: false, commission: existing };
  }

  const availableExecs = executorCandidates.filter(c => c.entityId !== pickedTarget!.entityId);
  const resolvedExec = (pickedExecutorId
    ? availableExecs.find(c => c.characterId === pickedExecutorId)
    : undefined) ?? availableExecs[0];
  if (!resolvedExec) {
    return { linked: false, reason: "no_non_target_executor" };
  }

  const channel = inferChannelFromText(text, resolvedExec.recommendedChannel);
  const targetGrade = inferGradeFromText(text);

  syncingFromOngoingEvent = true;
  try {
    const res = createIntelCommission({
      clientEntityId,
      targetEntityId: pickedTarget.entityId,
      executorCharacterId: resolvedExec.characterId,
      channel,
      targetGrade,
      now,
    });
    if (!res.ok || !res.commission) {
      return { linked: false, reason: res.error || "create_failed" };
    }
    const commission = res.commission;
    updateCharacterLifeState(characterId, cur => {
      if (!cur.ongoingEvent || cur.ongoingEvent.status !== "active") return cur;
      const threadHint = `已正式委托${commission.executorName}（${INTEL_CHANNEL_LABELS[commission.channel]}，报酬¥${commission.fee}，预计${commission.durationHours}h出结果）`;
      const nextThread = cur.ongoingEvent.pendingThread?.includes("已正式委托")
        ? cur.ongoingEvent.pendingThread
        : `${cur.ongoingEvent.pendingThread ? `${cur.ongoingEvent.pendingThread}；` : ""}${threadHint}`.slice(0, 140);
      return {
        ...cur,
        ongoingEvent: {
          ...cur.ongoingEvent,
          intelCommissionId: commission.id,
          expectedEndAt: commission.dueAt,
          pendingThread: nextThread,
          lastUpdatedAt: now.toISOString(),
        },
      };
    });
    return { linked: true, created: true, commission };
  } finally {
    syncingFromOngoingEvent = false;
  }
}

/** 扫描所有开启生活系统的角色，为尚未挂接委托的存量调查类突发事件幂等补挂。 */
export function syncAllActiveOngoingEventsToIntel(now = new Date()): number {
  const settings = loadIntelSettings();
  if (!settings.enabled) return 0;
  let linkedCount = 0;
  for (const ch of loadCharacters()) {
    const life = loadCharacterLifeState(ch.id);
    if (!life.enabled || !life.ongoingEvent || life.ongoingEvent.status !== "active") continue;
    if (life.ongoingEvent.intelCommissionId) continue;
    const res = syncOngoingEventToIntelCommission(ch.id, life.ongoingEvent, now);
    if (res.linked) linkedCount += 1;
  }
  return linkedCount;
}

/**
 * 情报系统 → 日程与突发事件（派发时同步）：
 * - 委托人为角色：自动关联/创建对应进行中突发事件，并写入派发锚点；
 * - 执行者为角色：写入轻量接单锚点，后续日程自然体现其在办这件事。
 */
function handleIntelCommissionCreated(commission: IntelCommission, now: Date): void {
  const clientParsed = parseEntityId(commission.clientEntityId);
  const execParsed = parseEntityId(commission.executorEntityId);
  const nowIso = now.toISOString();

  if (clientParsed.kind === "character") {
    const clientCharId = clientParsed.rawId;
    const life = loadCharacterLifeState(clientCharId);
    if (life.enabled) {
      if (!syncingFromOngoingEvent) {
        const curEv = life.ongoingEvent?.status === "active" ? life.ongoingEvent : null;
        const canAttachExisting = Boolean(
          curEv && (
            curEv.intelCommissionId === commission.id
            || (!curEv.intelCommissionId
              && (curEv.title.includes(commission.targetName)
                || curEv.summary.includes(commission.targetName)
                || curEv.pendingThread.includes(commission.targetName)))
          ),
        );

        if (canAttachExisting && curEv) {
          saveCharacterLifeState({
            ...life,
            ongoingEvent: {
              ...curEv,
              intelCommissionId: commission.id,
              expectedEndAt: commission.dueAt,
              pendingThread: `已派${commission.executorName}通过${INTEL_CHANNEL_LABELS[commission.channel]}查「${commission.targetName}」（预计${commission.durationHours}h）`.slice(0, 140),
              lastUpdatedAt: nowIso,
            },
          });
        } else if (!curEv) {
          saveCharacterLifeState({
            ...life,
            ongoingEvent: {
              id: `sevt_intel_${commission.id}`,
              title: `暗中调查「${commission.targetName}」`.slice(0, 48),
              summary: `已支付报酬 ¥${commission.fee}，委托${commission.executorName}通过${INTEL_CHANNEL_LABELS[commission.channel]}调查「${commission.targetName}」（${INTEL_GRADE_LABELS[commission.targetGrade]}）。`.slice(0, 180),
              startedAt: commission.createdAt || nowIso,
              lastUpdatedAt: nowIso,
              pendingThread: `等待${commission.executorName}回报核实线索（预计 ${commission.durationHours} 小时）`.slice(0, 140),
              status: "active",
              tier: "medium",
              category: "social",
              expectedEndAt: commission.dueAt,
              progressStage: 1,
              causalSeed: `调查${commission.targetName}`,
              intelCommissionId: commission.id,
            },
          });
        }
      }

      appendPendingAnchor(
        clientCharId,
        {
          activity: `派${commission.executorName}调查「${commission.targetName}」`,
          availability: "available",
          durationMinutes: 20,
          note: `已付报酬¥${commission.fee}，渠道：${INTEL_CHANNEL_LABELS[commission.channel]}`,
        },
        now,
      );
    }
  }

  if (execParsed.kind === "character") {
    const execLife = loadCharacterLifeState(execParsed.rawId);
    if (execLife.enabled) {
      appendPendingAnchor(
        execParsed.rawId,
        {
          activity: `受${commission.clientName}所托核查「${commission.targetName}」`,
          availability: "busy",
          durationMinutes: 35,
          note: `${INTEL_CHANNEL_LABELS[commission.channel]}调查委托（报酬¥${commission.fee}）`,
        },
        now,
      );
    }
  }
}

/**
 * 情报系统 → 日程与突发事件（结算时同步）：
 * - 委托人为角色：将真实掷骰结果与可追溯线索写回关联突发事件（推进至收束阶段）并登记锚点与近期事件；
 * - 若被反查暴露（compromised）且目标为角色：给目标写入警觉锚点（不泄露委托人）。
 */
function handleIntelCommissionSettled(
  commission: IntelCommission,
  newEntries: IntelEntry[],
  now: Date,
): void {
  const clientParsed = parseEntityId(commission.clientEntityId);
  const targetParsed = parseEntityId(commission.targetEntityId);
  const nowIso = now.toISOString();

  if (clientParsed.kind === "character") {
    const clientCharId = clientParsed.rawId;
    const life = loadCharacterLifeState(clientCharId);
    if (life.enabled) {
      const topFacts = newEntries.slice(0, 2).map(e => e.fact).join("；");
      const resultLine = commission.status === "completed"
        ? `调查完成：${topFacts || commission.summary || `已核实关于「${commission.targetName}」的线索`}`
        : commission.status === "compromised"
          ? `调查惊动对方：${topFacts ? `${topFacts}（行动已暴露）` : (commission.summary || "行动暴露，对方已起警觉")}`
          : `调查无果：${commission.summary || `暂未查到关于「${commission.targetName}」的有效线索`}`;

      const curEv = life.ongoingEvent?.status === "active" ? life.ongoingEvent : null;
      const isMatchedOngoing = Boolean(
        curEv && (
          curEv.intelCommissionId === commission.id
          || curEv.id === `sevt_intel_${commission.id}`
          || (isInvestigationLikeText(`${curEv.title} ${curEv.summary} ${curEv.pendingThread}`)
            && `${curEv.title} ${curEv.summary} ${curEv.pendingThread}`.includes(commission.targetName))
        ),
      );

      if (isMatchedOngoing && curEv) {
        saveCharacterLifeState({
          ...life,
          ongoingEvent: {
            ...curEv,
            intelCommissionId: commission.id,
            summary: resultLine.slice(0, 180),
            pendingThread: commission.status === "compromised"
              ? `线索回报已收尾，但「${commission.targetName}」可能已察觉异常，需留意后续风声`
              : `已收到${commission.executorName}的最终回报，本轮调查可自然收尾`,
            // 将 expectedEndAt 拨到此刻，促使下次滚动日程自然收束该事件，不再永远挂着
            expectedEndAt: nowIso,
            lastUpdatedAt: nowIso,
            progressStage: (curEv.progressStage ?? 1) + 1,
          },
        });
      }

      appendPendingAnchor(
        clientCharId,
        {
          activity: `听取${commission.executorName}关于「${commission.targetName}」的调查回报`,
          availability: "available",
          durationMinutes: 25,
          note: resultLine.slice(0, 90),
        },
        now,
      );

      recordCrossSystemRecentIncident(
        clientCharId,
        {
          tier: commission.status === "compromised" ? "medium" : "minor",
          category: "social",
          title: `查「${commission.targetName}」${commission.status === "completed" ? "获线索" : commission.status === "compromised" ? "被察觉" : "无果"}`,
          source: "intel",
        },
        now,
      );
    }
  }

  // 被反查暴露时，让被查目标角色在日程中自然感知到「有人在打听自己」（不泄密委托人身份）
  if (commission.status === "compromised" && targetParsed.kind === "character") {
    const targetCharId = targetParsed.rawId;
    const targetLife = loadCharacterLifeState(targetCharId);
    if (targetLife.enabled) {
      appendPendingAnchor(
        targetCharId,
        {
          activity: "察觉近期有人暗中打听自己的动向",
          availability: "available",
          durationMinutes: 20,
          note: `通过${INTEL_CHANNEL_LABELS[commission.channel]}留下的异常痕迹起了警觉`,
        },
        now,
      );
      recordCrossSystemRecentIncident(
        targetCharId,
        {
          tier: "minor",
          category: "social",
          title: "察觉有人暗中调查自己",
          source: "intel",
        },
        now,
      );
    }
  }
}

function onIntelLifecycle(event: IntelLifecycleEvent): void {
  if (event.kind === "created") {
    handleIntelCommissionCreated(event.commission, event.now);
  } else if (event.kind === "settled") {
    for (const item of event.results) {
      handleIntelCommissionSettled(item.commission, item.newEntries, event.now);
    }
  }
}

/**
 * 为角色滚动日程收集极简情报参考素材（零 AI 调用，严格隔离只看该角色自己可见的情报）：
 * 顺带惰性推进到期委托，确保委托到点自然结算。
 */
export function collectIntelScheduleHintsForCharacter(
  characterId: string,
  now = new Date(),
): string[] {
  const settings = loadIntelSettings();
  if (!settings.enabled || !characterId) return [];

  settleIntelCommissionsLazily(now);
  const store = loadIntelStore();
  const charEntity = makeCharEntityId(characterId);
  const hints: string[] = [];
  const nowMs = now.getTime();
  const recentWindowMs = 48 * 3_600_000;

  // 1) 作为委托人：进行中的委托
  const activeOwn = store.commissions.find(c => c.clientEntityId === charEntity && c.status === "in_progress");
  if (activeOwn) {
    hints.push(`已托${activeOwn.executorName}通过${INTEL_CHANNEL_LABELS[activeOwn.channel]}查「${activeOwn.targetName}」（进行中，等待回报）`);
  }

  // 2) 作为执行者：正在替人查的委托
  const activeExec = store.commissions.find(c => c.executorEntityId === charEntity && c.status === "in_progress");
  if (activeExec) {
    hints.push(`正替${activeExec.clientName}通过${INTEL_CHANNEL_LABELS[activeExec.channel]}核查「${activeExec.targetName}」（进行中）`);
  }

  // 3) 48 小时内刚结算的委托结果（仅委托方可见真实核实内容）
  const recentResolved = store.commissions.find(c =>
    c.clientEntityId === charEntity
    && c.status !== "in_progress"
    && c.status !== "canceled"
    && c.resolvedAt
    && (nowMs - Date.parse(c.resolvedAt)) <= recentWindowMs,
  );
  if (recentResolved) {
    const facts = store.entries
      .filter(e => e.commissionId === recentResolved.id)
      .slice(0, 2)
      .map(e => e.fact)
      .join("；");
    if (recentResolved.status === "completed") {
      hints.push(`已收到${recentResolved.executorName}查「${recentResolved.targetName}」的核实线索：${(facts || recentResolved.summary || "").slice(0, 72)}`);
    } else if (recentResolved.status === "compromised") {
      hints.push(`查「${recentResolved.targetName}」行动可能已暴露惊动对方${facts ? `（已得线索：${facts.slice(0, 48)}）` : ""}`);
    } else {
      hints.push(`托${recentResolved.executorName}查「${recentResolved.targetName}」暂未获有效线索`);
    }
  }

  // 4) 48 小时内作为目标被反查察觉（只提示警觉，不泄密委托人）
  const detectedSelf = store.commissions.find(c =>
    c.targetEntityId === charEntity
    && c.status === "compromised"
    && c.resolvedAt
    && (nowMs - Date.parse(c.resolvedAt)) <= recentWindowMs,
  );
  if (detectedSelf) {
    hints.push(`近期察觉有人通过${INTEL_CHANNEL_LABELS[detectedSelf.channel]}暗中打听自己的底细，保持警惕`);
  }

  return hints.slice(0, 3);
}

/** 初始化情报 ↔ 日程/突发事件桥接订阅（幂等，返回取消订阅函数）。 */
export function initWorldIntelBridge(): () => void {
  if (bridgeInitialized) return () => {};
  bridgeInitialized = true;
  unsubscribeIntelLifecycle = subscribeIntelLifecycle(onIntelLifecycle);
  return () => {
    bridgeInitialized = false;
    unsubscribeIntelLifecycle?.();
    unsubscribeIntelLifecycle = null;
  };
}

// 模块加载时自动挂载一次生命周期监听，保证无论从设置面板还是日程调度触发都能即时双向同步
if (typeof window !== "undefined") {
  initWorldIntelBridge();
}
