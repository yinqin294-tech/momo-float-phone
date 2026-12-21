/**
 * 回复后重任务错峰队列（Post-Reply Staggered Queue）
 *
 * 目标：避免 AI 回复落盘与渲染的同一帧并发执行记忆总结、生活档案提取、
 * 日程/世界事件同步、自动化触发等重活，防止 iOS WebKit 内存峰值触发 Jetsam 闪退。
 *
 * 边界保障：
 * - 入队时强制锁定当次回复的 sessionId、characterId、targetUserId；
 * - 执行器通过闭包上下文把锁定身份透传给任务，并可由调用方传入 isScopeStillValid 校验，
 *   防止用户在 1.2s 延迟窗口内切换会话或切换用户身份导致串户。
 */

export interface PostReplyTaskScope {
  /** 当次回复归属的会话 ID */
  sessionId: string
  /** 当次回复归属的角色 ID */
  characterId: string
  /** 当次回复归属的目标用户/账号 ID（空字符串表示默认本地用户） */
  targetUserId: string
}

export interface PostReplyTaskOptions {
  /** 任务标识，用于去重与调试日志 */
  id: string
  /** 锁定的归属上下文（入队瞬间固化，禁止在回调内再读取易变的全局当前会话/用户） */
  scope: PostReplyTaskScope
  /** 首次延迟毫秒数（默认 1200ms，留出首帧渲染与 GC 窗口） */
  delayMs?: number
  /** 可选：若同 key 已有待执行任务，是否替换为最新任务（默认 false） */
  dedupeKey?: string
  /**
   * 可选：执行前二次校验（例如某些纯 UI 刷新任务仅在仍在同一会话时才需要跑）。
   * 后台持久化任务一般不需要拦截，只需使用 ctx.scope 里的锁定身份即可。
   */
  shouldRun?: (scope: PostReplyTaskScope) => boolean
  /** 实际任务函数，接收已锁定的不可变 scope */
  run: (scope: Readonly<PostReplyTaskScope>) => void | Promise<void>
}

interface QueuedTask {
  id: string
  dedupeKey?: string
  scope: Readonly<PostReplyTaskScope>
  readyAt: number
  shouldRun?: (scope: PostReplyTaskScope) => boolean
  run: (scope: Readonly<PostReplyTaskScope>) => void | Promise<void>
}

import { kvGet } from './kv-db'
import { isChatGenerationOrLlmBusy, subscribeChatLlmIdle } from './world-llm-queue'

const CHAT_SETTINGS_KEY = 'ai_phone_chat_settings_v1'
const DEFAULT_INITIAL_DELAY_MS = 1200
const STAGGER_GAP_MS = 320
const BUSY_DEFER_POLL_MS = 2000
const IDLE_RESUME_DELAY_MS = 1500

const queue: QueuedTask[] = []
let timer: ReturnType<typeof setTimeout> | null = null
let running = false
let idleSubscribed = false

function isLowMemoryModeForPostReply(): boolean {
  if (typeof window === 'undefined') return true
  try {
    const raw = kvGet(CHAT_SETTINGS_KEY)
    if (!raw) return true
    const parsed = JSON.parse(raw) as { lowMemoryProtectionEnabled?: unknown }
    return parsed?.lowMemoryProtectionEnabled !== false
  } catch {
    return true
  }
}

function ensureIdleSubscription(): void {
  if (idleSubscribed) return
  idleSubscribed = true
  subscribeChatLlmIdle(() => {
    if (!running && queue.length > 0) {
      scheduleNext(IDLE_RESUME_DELAY_MS)
    }
  })
}

function freezeScope(scope: PostReplyTaskScope): Readonly<PostReplyTaskScope> {
  return Object.freeze({
    sessionId: String(scope.sessionId || ''),
    characterId: String(scope.characterId || ''),
    targetUserId: String(scope.targetUserId || ''),
  })
}

function scheduleNext(delayMs: number) {
  if (timer !== null) {
    clearTimeout(timer)
    timer = null
  }
  timer = setTimeout(() => {
    timer = null
    void drainQueue()
  }, Math.max(0, delayMs))
}

async function drainQueue() {
  if (running) return
  if (queue.length === 0) return

  const now = Date.now()
  // 找到最早到期的任务
  let nextIdx = -1
  let earliestReadyAt = Infinity
  for (let i = 0; i < queue.length; i++) {
    const t = queue[i]
    if (t.readyAt <= now) {
      nextIdx = i
      break
    }
    if (t.readyAt < earliestReadyAt) {
      earliestReadyAt = t.readyAt
    }
  }

  if (nextIdx === -1) {
    scheduleNext(earliestReadyAt - now)
    return
  }

  // 低内存保护：只要当前仍有活跃的聊天/自定义 App 生成任务在跑，后置重任务（记忆总结、
  // 日程提取等）自动退让，避免与 2964 历史私聊或群聊落盘在堆上撞车触发 iOS Jetsam 强杀。
  if (isLowMemoryModeForPostReply() && isChatGenerationOrLlmBusy()) {
    ensureIdleSubscription()
    scheduleNext(BUSY_DEFER_POLL_MS)
    return
  }

  const [task] = queue.splice(nextIdx, 1)
  running = true
  try {
    const allowed = task.shouldRun ? task.shouldRun(task.scope) : true
    if (allowed) {
      await task.run(task.scope)
    }
  } catch (err) {
    if (typeof console !== 'undefined' && console.warn) {
      console.warn(`[post-reply-queue] 任务执行失败 (${task.id}):`, err)
    }
  } finally {
    running = false
    if (queue.length > 0) {
      // 任务之间强制错峰间隔，避免背靠背连续分配大对象
      scheduleNext(STAGGER_GAP_MS)
    }
  }
}

/**
 * 将回复后重任务加入错峰队列。
 * 归属信息（sessionId / characterId / targetUserId）在入队瞬间冻结锁定。
 */
export function enqueuePostReplyTask(options: PostReplyTaskOptions): void {
  const lockedScope = freezeScope(options.scope)
  const delayMs = typeof options.delayMs === 'number' ? Math.max(0, options.delayMs) : DEFAULT_INITIAL_DELAY_MS
  const readyAt = Date.now() + delayMs

  if (options.dedupeKey) {
    const scopedDedupeKey = `${lockedScope.targetUserId}::${lockedScope.sessionId}::${options.dedupeKey}`
    const existingIdx = queue.findIndex((item) => item.dedupeKey === scopedDedupeKey)
    if (existingIdx !== -1) {
      queue.splice(existingIdx, 1)
    }
    queue.push({
      id: options.id,
      dedupeKey: scopedDedupeKey,
      scope: lockedScope,
      readyAt,
      shouldRun: options.shouldRun,
      run: options.run,
    })
  } else {
    queue.push({
      id: options.id,
      scope: lockedScope,
      readyAt,
      shouldRun: options.shouldRun,
      run: options.run,
    })
  }

  if (!running && timer === null) {
    scheduleNext(delayMs)
  }
}

/**
 * 获取当前排队中的任务数量（用于状态观测/调试）
 */
export function getPostReplyQueueLength(): number {
  return queue.length + (running ? 1 : 0)
}
