"use client";

// lib/xiaohongshu-auto-service.ts
// 小红书「定时自动活跃与互动概率」前台节流调度引擎：
// 1. 仅在浏览器标签页可见（document.visibilityState === "visible"）且总开关 enabled === true 时触发；
// 2. 全局单并发串行锁（同一时刻最多运行 1 个自动任务）+ 最小冷却间隔（60s），严防烧 Token；
// 3. 严格遵守世界角色白名单（excludedCharacterIds）与角色作息免打扰（getProactiveScheduleBlock）；
// 4. 所有自动发帖、自动刷小红书互动与「立即发帖」统一走 lib/xiaohongshu-bg-tasks.ts 后台任务中心；
// 5. 预留帖子可见性/评论权限及黑名单校验钩子（供批次 4 接入硬拦截）。

import { bgSetInterval } from "./bg-timer";
import { loadCharacters } from "./character-storage";
import { isKvHydrated } from "./kv-db";
import { getProactiveScheduleBlock } from "./life-engine-storage";
import {
  startXhsCharacterBrowseTask,
  startXhsCharacterPostTask,
} from "./xiaohongshu-bg-tasks";
import type { XiaohongshuNote } from "./xiaohongshu-types";
import {
  canAccountCommentNote,
  canAccountViewNote,
  isCharacterInXhsWorld,
  loadXhsAutoActivityConfig,
  loadXhsWorldSchedule,
  resolveCurrentXhsOwnerUserId,
  resolveXhsWorldviewIdForOwner,
  saveXhsWorldSchedule,
} from "./xiaohongshu-v2-storage";
import type { XhsAutoPostSchedule } from "./xiaohongshu-v2-types";

const POLL_INTERVAL_MS = 15_000;
const GLOBAL_MIN_COOLDOWN_MS = 60_000;

export const XHS_IMMEDIATE_POST_DONE_EVENT = "xhs-immediate-post-done";

export type XhsAutoNotePermissionHooks = {
  canCharacterSeeNote?: (note: XiaohongshuNote, characterId: string) => boolean;
  canCharacterCommentNote?: (note: XiaohongshuNote, characterId: string) => boolean;
};

let permissionHooks: XhsAutoNotePermissionHooks = {};

/** 批次 4 正式接入双端权限与黑名单硬拦截钩子（默认绑定 canAccountViewNote / canAccountCommentNote） */
export function registerXhsAutoPermissionHooks(hooks: XhsAutoNotePermissionHooks): void {
  permissionHooks = { ...permissionHooks, ...hooks };
}

function resolveDefaultPermissionHooks(worldviewId: string): Required<XhsAutoNotePermissionHooks> {
  return {
    canCharacterSeeNote: (note, characterId) => {
      if (!canAccountViewNote(worldviewId, note, { characterId })) return false;
      return permissionHooks.canCharacterSeeNote ? permissionHooks.canCharacterSeeNote(note, characterId) : true;
    },
    canCharacterCommentNote: (note, characterId) => {
      if (!canAccountCommentNote(worldviewId, note, { characterId })) return false;
      return permissionHooks.canCharacterCommentNote ? permissionHooks.canCharacterCommentNote(note, characterId) : true;
    },
  };
}

// 启动模块即默认注册世界双端权限校验钩子，确保零空窗期
registerXhsAutoPermissionHooks({
  canCharacterSeeNote: (note, characterId) =>
    canAccountViewNote(resolveXhsWorldviewIdForOwner(resolveCurrentXhsOwnerUserId()), note, { characterId }),
  canCharacterCommentNote: (note, characterId) =>
    canAccountCommentNote(resolveXhsWorldviewIdForOwner(resolveCurrentXhsOwnerUserId()), note, { characterId }),
});

let serviceStarted = false;
let cancelPoll: (() => void) | null = null;
let autoTaskInFlight = false;

const immediateQueue: Array<{ worldviewId: string; ownerUserId: string; characterId: string }> = [];
let immediateQueueRunning = false;

export function isXhsAutoServiceRunning(): boolean {
  return serviceStarted;
}

export function isXhsAutoTaskInFlight(): boolean {
  return autoTaskInFlight || immediateQueueRunning;
}

export function startXhsAutoActivityService(): void {
  if (typeof window === "undefined" || serviceStarted) return;
  serviceStarted = true;
  cancelPoll = bgSetInterval(() => {
    void tickXhsAutoActivity();
  }, POLL_INTERVAL_MS);
}

export function stopXhsAutoActivityService(): void {
  if (cancelPoll) {
    cancelPoll();
    cancelPoll = null;
  }
  serviceStarted = false;
}

function computeNextPostTimestamp(nowMs: number, minMinutes: number, maxMinutes: number): number {
  const safeMin = Math.max(5, minMinutes);
  const safeMax = Math.max(safeMin, maxMinutes);
  const minutes = safeMin + Math.random() * (safeMax - safeMin);
  return nowMs + Math.round(minutes * 60_000);
}

function ensureCharacterPostSchedule(
  schedules: Record<string, XhsAutoPostSchedule>,
  characterId: string,
  nowMs: number,
  minMinutes: number,
  maxMinutes: number,
): { schedule: XhsAutoPostSchedule; created: boolean } {
  const existing = schedules[characterId];
  if (existing && Number.isFinite(existing.nextPostAt) && existing.nextPostAt > 0) {
    return { schedule: existing, created: false };
  }
  // 首次纳入调度：错峰延迟（最小间隔的 20%~60%，至少 2 分钟），避免打开总开关瞬间集体发帖
  const initialDelayMs = Math.max(
    120_000,
    Math.round((minMinutes * (0.2 + Math.random() * 0.4)) * 60_000),
  );
  const created: XhsAutoPostSchedule = {
    characterId,
    lastPostAt: 0,
    nextPostAt: nowMs + initialDelayMs,
  };
  schedules[characterId] = created;
  return { schedule: created, created: true };
}

async function tickXhsAutoActivity(): Promise<void> {
  if (typeof window === "undefined") return;
  if (!isKvHydrated()) return;
  if (document.visibilityState !== "visible") return;
  if (autoTaskInFlight || immediateQueueRunning) return;

  const ownerUserId = resolveCurrentXhsOwnerUserId();
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const config = loadXhsAutoActivityConfig(worldviewId);

  // 总开关关闭：零 LLM 调用
  if (!config.enabled) return;

  const now = Date.now();
  const scheduleBucket = loadXhsWorldSchedule(worldviewId);

  // 全局防烧 Token 最小冷却间隔
  if (scheduleBucket.lastGlobalAutoRunAt > 0 && now - scheduleBucket.lastGlobalAutoRunAt < GLOBAL_MIN_COOLDOWN_MS) {
    return;
  }

  const allCharacters = loadCharacters();
  const charById = new Map(allCharacters.map(c => [c.id, c]));

  // 1. 优先检查到期「自动发帖角色」（严格过滤世界白名单 + 作息免打扰）
  const eligiblePostCharIds = config.autoPostCharacterIds.filter(
    id => charById.has(id) && isCharacterInXhsWorld(worldviewId, id),
  );

  let scheduleDirty = false;
  let duePostCharId: string | null = null;

  for (const charId of eligiblePostCharIds) {
    const { schedule, created } = ensureCharacterPostSchedule(
      scheduleBucket.postSchedules,
      charId,
      now,
      config.postIntervalMinMinutes,
      config.postIntervalMaxMinutes,
    );
    if (created) scheduleDirty = true;
    if (!duePostCharId && schedule.nextPostAt <= now) {
      if (getProactiveScheduleBlock(charId, new Date(now)).blocked) continue;
      duePostCharId = charId;
    }
  }

  if (scheduleDirty && !duePostCharId) {
    saveXhsWorldSchedule(worldviewId, scheduleBucket);
  }

  if (duePostCharId) {
    const character = charById.get(duePostCharId);
    if (character) {
      // 先推进下次发帖时间并落盘，避免异常时死循环重试
      scheduleBucket.postSchedules[duePostCharId] = {
        characterId: duePostCharId,
        lastPostAt: now,
        nextPostAt: computeNextPostTimestamp(now, config.postIntervalMinMinutes, config.postIntervalMaxMinutes),
      };
      scheduleBucket.lastGlobalAutoRunAt = now;
      saveXhsWorldSchedule(worldviewId, scheduleBucket);

      const effectiveHooks = resolveDefaultPermissionHooks(worldviewId);
      autoTaskInFlight = true;
      try {
        await startXhsCharacterPostTask({
          ownerUserId,
          worldviewId,
          characterId: character.id,
          characterName: character.name,
          isImmediate: false,
          canCharacterSeeNote: effectiveHooks.canCharacterSeeNote,
        });
      } catch (err) {
        console.warn("[XiaohongshuAuto] Scheduled post failed:", character.name, err);
      } finally {
        autoTaskInFlight = false;
      }
      return;
    }
  }

  // 2. 检查到期「自动刷小红书角色」（严格过滤世界白名单 + 作息免打扰）
  const eligibleBrowseCharIds = config.autoBrowseCharacterIds.filter(
    id => charById.has(id) && isCharacterInXhsWorld(worldviewId, id),
  );
  const browseIntervalMs = Math.max(2, config.browseIntervalMinutes) * 60_000;

  let dueBrowseCharId: string | null = null;
  for (const charId of eligibleBrowseCharIds) {
    const lastBrowseAt = scheduleBucket.lastBrowseAtByCharId[charId] ?? 0;
    if (now - lastBrowseAt >= browseIntervalMs) {
      if (getProactiveScheduleBlock(charId, new Date(now)).blocked) continue;
      dueBrowseCharId = charId;
      break;
    }
  }

  if (dueBrowseCharId) {
    const character = charById.get(dueBrowseCharId);
    if (character) {
      scheduleBucket.lastBrowseAtByCharId[dueBrowseCharId] = now;
      scheduleBucket.lastGlobalAutoRunAt = now;
      saveXhsWorldSchedule(worldviewId, scheduleBucket);

      const effectiveHooks = resolveDefaultPermissionHooks(worldviewId);
      autoTaskInFlight = true;
      try {
        await startXhsCharacterBrowseTask({
          ownerUserId,
          worldviewId,
          characterId: character.id,
          characterName: character.name,
          seePostProb: config.seePostProb,
          likeProb: config.likeProb,
          commentProb: config.commentProb,
          authorReplyProb: config.authorReplyProb,
          npcCommentProb: config.npcCommentProb,
          prioritizeRelationNetwork: config.prioritizeRelationNetwork !== false,
          canCharacterSeeNote: effectiveHooks.canCharacterSeeNote,
          canCharacterCommentNote: effectiveHooks.canCharacterCommentNote,
        });
      } catch (err) {
        console.warn("[XiaohongshuAuto] Scheduled browse failed:", character.name, err);
      } finally {
        autoTaskInFlight = false;
      }
    }
  }
}

async function drainImmediatePostQueue(): Promise<void> {
  if (immediateQueueRunning) return;
  immediateQueueRunning = true;
  try {
    const allCharacters = loadCharacters();
    while (immediateQueue.length > 0) {
      const item = immediateQueue.shift()!;
      const character = allCharacters.find(c => c.id === item.characterId);
      if (!character || !isCharacterInXhsWorld(item.worldviewId, character.id)) continue;
      const effectiveHooks = resolveDefaultPermissionHooks(item.worldviewId);
      autoTaskInFlight = true;
      try {
        await startXhsCharacterPostTask({
          ownerUserId: item.ownerUserId,
          worldviewId: item.worldviewId,
          characterId: character.id,
          characterName: character.name,
          isImmediate: true,
          canCharacterSeeNote: effectiveHooks.canCharacterSeeNote,
        });
        // 顺手更新该角色的定时发帖排期，避免刚手动发完立刻又自动发
        const cfg = loadXhsAutoActivityConfig(item.worldviewId);
        const sched = loadXhsWorldSchedule(item.worldviewId);
        const now = Date.now();
        sched.postSchedules[character.id] = {
          characterId: character.id,
          lastPostAt: now,
          nextPostAt: computeNextPostTimestamp(now, cfg.postIntervalMinMinutes, cfg.postIntervalMaxMinutes),
        };
        saveXhsWorldSchedule(item.worldviewId, sched);
      } catch (err) {
        console.warn("[XiaohongshuAuto] Immediate post failed:", character.name, err);
      } finally {
        autoTaskInFlight = false;
      }
    }
  } finally {
    immediateQueueRunning = false;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(XHS_IMMEDIATE_POST_DONE_EVENT));
    }
  }
}

/**
 * 快捷「立即发帖」入口（不受总开关 enabled 限制，但严格受当前世界角色白名单约束）：
 * 脱离组件生命周期，走 lib/xiaohongshu-bg-tasks.ts 后台顺序执行。
 */
export function triggerXhsImmediateCharacterPost(
  worldviewId: string,
  characterIds: string | string[],
  ownerUserId = resolveCurrentXhsOwnerUserId(),
): void {
  const ids = Array.isArray(characterIds) ? characterIds : [characterIds];
  for (const id of ids) {
    if (!id || !isCharacterInXhsWorld(worldviewId, id)) continue;
    immediateQueue.push({ worldviewId, ownerUserId, characterId: id });
  }
  void drainImmediatePostQueue();
}
