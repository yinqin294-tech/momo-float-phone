import {
  canConsumeWorldLlmQuota,
  loadWorldScheduleSettings,
  recordWorldLlmCall,
} from "./world-schedule-settings";
import type { WorldLlmPriority } from "./world-schedule-types";

export class WorldQuotaExceededError extends Error {
  constructor(message = "今日世界日程 AI 调用已达上限") {
    super(message);
    this.name = "WorldQuotaExceededError";
  }
}

const PRIORITY_WEIGHT: Record<WorldLlmPriority, number> = {
  chat: 0,
  schedule_change: 1,
  schedule_roll: 2,
  other: 3,
};

type QueuedTask<T> = {
  id: number;
  priority: WorldLlmPriority;
  quotaKind?: "rolling" | "chat_change" | "other";
  skipQuota?: boolean;
  label?: string;
  run: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
};

let nextTaskId = 1;
let activeChatRequests = 0;
let activeGenerationScopes = 0;
let runningWorldTasks = 0;
const pendingQueue: QueuedTask<unknown>[] = [];
const idleListeners = new Set<() => void>();

function notifyIdleIfNeeded(): void {
  if (activeChatRequests > 0 || activeGenerationScopes > 0) return;
  idleListeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // ignore listener errors
    }
  });
}

function getMaxConcurrency(): number {
  const configured = loadWorldScheduleSettings().maxConcurrency;
  return Math.max(1, Math.min(5, configured || 2));
}

function shouldDeferForChat(priority: WorldLlmPriority): boolean {
  if (priority === "other") {
    // 最低优先级后台任务（如拉黑破冰邮件、离线补账等）严格避让全部活跃聊天请求与生成周期
    return activeChatRequests > 0 || activeGenerationScopes > 0;
  }
  if (activeChatRequests <= 0) return false;
  // 聊天进行中时，低优先级滚动生成自动让路，绝不阻塞或争抢聊天限流额度
  return priority === "schedule_roll";
}

function drainQueue(): void {
  const maxConc = getMaxConcurrency();
  while (runningWorldTasks < maxConc && pendingQueue.length > 0) {
    // 队列保持按优先级升序、同级 FIFO
    pendingQueue.sort((a, b) => PRIORITY_WEIGHT[a.priority] - PRIORITY_WEIGHT[b.priority] || a.id - b.id);
    const nextIdx = pendingQueue.findIndex(task => !shouldDeferForChat(task.priority));
    if (nextIdx < 0) break;

    const [task] = pendingQueue.splice(nextIdx, 1);
    if (!task) break;

    if (!task.skipQuota && task.priority !== "chat") {
      if (!canConsumeWorldLlmQuota()) {
        task.reject(new WorldQuotaExceededError());
        continue;
      }
      recordWorldLlmCall(task.quotaKind ?? (task.priority === "schedule_change" ? "chat_change" : task.priority === "schedule_roll" ? "rolling" : "other"));
    }

    runningWorldTasks += 1;
    Promise.resolve()
      .then(() => task.run())
      .then(
        value => task.resolve(value),
        err => task.reject(err),
      )
      .finally(() => {
        runningWorldTasks = Math.max(0, runningWorldTasks - 1);
        drainQueue();
      });
  }
}

/**
 * 聊天高优请求进入时登记，保证世界层低优滚动请求主动避让。
 * 返回释出回调（必须在 finally 中调用）。
 */
export function enterChatLlmPriorityWindow(): () => void {
  activeChatRequests += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeChatRequests = Math.max(0, activeChatRequests - 1);
    if (activeChatRequests === 0) {
      drainQueue();
    }
    notifyIdleIfNeeded();
  };
}

/**
 * 登记一次完整的聊天后台生成生命周期（覆盖提示词装配、LLM 请求、解析与落盘全过程），
 * 供 post-reply-queue / log:flush / 自定义 App 后台事件等低优先级重任务避让并发内存峰值。
 */
export function enterActiveChatGenerationWindow(): () => void {
  activeGenerationScopes += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeGenerationScopes = Math.max(0, activeGenerationScopes - 1);
    if (activeGenerationScopes === 0 && activeChatRequests === 0) {
      drainQueue();
    }
    notifyIdleIfNeeded();
  };
}

/** 当前是否存在任意活跃的聊天/自定义 App 生成任务或高优 LLM 请求。 */
export function isChatGenerationOrLlmBusy(): boolean {
  return activeChatRequests > 0 || activeGenerationScopes > 0;
}

/** 订阅全部活跃聊天生成与高优 LLM 请求归零（进入空闲）的时刻。 */
export function subscribeChatLlmIdle(listener: () => void): () => void {
  idleListeners.add(listener);
  return () => {
    idleListeners.delete(listener);
  };
}

/**
 * 将世界层 / 日程层的 AI 任务提交至统一优先级队列：
 * 优先级严格遵循：chat > schedule_change > schedule_roll > other。
 */
export function enqueueWorldLlmTask<T>(options: {
  priority: WorldLlmPriority;
  quotaKind?: "rolling" | "chat_change" | "other";
  skipQuota?: boolean;
  label?: string;
  run: () => Promise<T>;
}): Promise<T> {
  if (options.priority === "chat") {
    const release = enterChatLlmPriorityWindow();
    return Promise.resolve()
      .then(() => options.run())
      .finally(release);
  }

  return new Promise<T>((resolve, reject) => {
    pendingQueue.push({
      id: nextTaskId++,
      priority: options.priority,
      quotaKind: options.quotaKind,
      skipQuota: options.skipQuota,
      label: options.label,
      run: options.run,
      resolve: resolve as (value: unknown) => void,
      reject,
    });
    drainQueue();
  });
}

export function getWorldLlmQueueSnapshot(): {
  activeChatRequests: number;
  activeGenerationScopes: number;
  running: number;
  pending: number;
} {
  return {
    activeChatRequests,
    activeGenerationScopes,
    running: runningWorldTasks,
    pending: pendingQueue.length,
  };
}
