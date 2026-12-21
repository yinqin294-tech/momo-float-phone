'use client'

import React, { useCallback, useSyncExternalStore } from 'react'

/**
 * 独立多槽位流式回复外部 Store + 隔离渲染组件
 *
 * 目标：
 * 1. 流式吐字期间不再通过 ChatRoom 根组件的 useState 高频 setState，
 *    避免带动 9000 行 ChatRoom 与历史消息列表每 16ms 全量 diff；
 * 2. 按 sessionId 独立分槽位存储与节流（低内存 100ms / 普通 50ms），
 *    支持多聊天室并发后台生成互不覆盖、精准通知单个会话订阅者；
 * 3. 聊天室切走卸载再切回时，只要后台仍在生成，挂载瞬间即可恢复流式预览。
 */

export interface ChatStreamGroupPart {
  characterId: string
  characterName: string
  texts: string[]
}

export interface ChatStreamPreviewPayload {
  /** 单聊：按空行定型的分段气泡列表，最后一段在打字 */
  texts?: string[]
  /** 群聊：按角色分组的流式气泡列表 */
  parts?: ChatStreamGroupPart[]
}

export interface ChatStreamPreviewState {
  sessionId: string
  payload: ChatStreamPreviewPayload | null
}

interface SessionStreamSlot {
  payload: ChatStreamPreviewPayload | null
  pending: ChatStreamPreviewPayload | null
  timer: ReturnType<typeof setTimeout> | null
  lastEmitAt: number
}

const slots = new Map<string, SessionStreamSlot>()
const sessionListeners = new Map<string, Set<() => void>>()
const globalListeners = new Set<() => void>()

function getOrCreateSlot(sessionId: string): SessionStreamSlot {
  let slot = slots.get(sessionId)
  if (!slot) {
    slot = {
      payload: null,
      pending: null,
      timer: null,
      lastEmitAt: 0,
    }
    slots.set(sessionId, slot)
  }
  return slot
}

function notifySession(sessionId: string): void {
  const scoped = sessionListeners.get(sessionId)
  if (scoped) {
    scoped.forEach((listener) => {
      try {
        listener()
      } catch {
        // ignore listener errors
      }
    })
  }
  globalListeners.forEach((listener) => {
    try {
      listener()
    } catch {
      // ignore listener errors
    }
  })
}

function emitSlotNow(sessionId: string, nextPayload: ChatStreamPreviewPayload | null): void {
  if (!nextPayload) {
    const existing = slots.get(sessionId)
    if (!existing) return
    if (existing.timer !== null) {
      clearTimeout(existing.timer)
      existing.timer = null
    }
    const hadPayload = existing.payload !== null
    existing.payload = null
    existing.pending = null
    slots.delete(sessionId)
    if (hadPayload) {
      notifySession(sessionId)
    }
    return
  }

  const slot = getOrCreateSlot(sessionId)
  // 构造新对象引用，保证 useSyncExternalStore 稳定感知变更
  slot.payload = {
    ...(nextPayload.texts ? { texts: nextPayload.texts } : {}),
    ...(nextPayload.parts ? { parts: nextPayload.parts } : {}),
  }
  slot.lastEmitAt = Date.now()
  notifySession(sessionId)
}

/**
 * 更新指定会话的流式预览载荷（按 sessionId 独立节流，多会话并发互不干扰）。
 * lowMemoryProtection 为 true 时按 100ms 节流，否则按 50ms 节流。
 */
export function updateChatStreamPreview(
  sessionId: string,
  payload: ChatStreamPreviewPayload | null,
  lowMemoryProtection = true
): void {
  if (!sessionId) return
  if (!payload || (!payload.texts?.length && !payload.parts?.length)) {
    clearChatStreamPreview(sessionId)
    return
  }

  const slot = getOrCreateSlot(sessionId)
  const intervalMs = lowMemoryProtection ? 100 : 50
  const now = Date.now()
  const elapsed = now - slot.lastEmitAt

  if (elapsed >= intervalMs && slot.timer === null) {
    slot.pending = null
    emitSlotNow(sessionId, payload)
    return
  }

  slot.pending = payload
  if (slot.timer === null) {
    const waitMs = Math.max(16, intervalMs - elapsed)
    slot.timer = setTimeout(() => {
      const currentSlot = slots.get(sessionId)
      if (!currentSlot) return
      currentSlot.timer = null
      if (currentSlot.pending) {
        const toEmit = currentSlot.pending
        currentSlot.pending = null
        emitSlotNow(sessionId, toEmit)
      }
    }, waitMs)
  }
}

/**
 * 立即清空指定会话的流式预览（不传 sessionId 时清空全部会话槽位）。
 */
export function clearChatStreamPreview(sessionId?: string): void {
  if (sessionId) {
    const slot = slots.get(sessionId)
    if (!slot) return
    if (slot.timer !== null) {
      clearTimeout(slot.timer)
      slot.timer = null
    }
    const hadPayload = slot.payload !== null
    slot.payload = null
    slot.pending = null
    slots.delete(sessionId)
    if (hadPayload) {
      notifySession(sessionId)
    }
    return
  }

  const affectedSessionIds: string[] = []
  for (const [sid, slot] of slots.entries()) {
    if (slot.timer !== null) {
      clearTimeout(slot.timer)
      slot.timer = null
    }
    if (slot.payload !== null) {
      affectedSessionIds.push(sid)
    }
    slot.payload = null
    slot.pending = null
  }
  slots.clear()
  for (const sid of affectedSessionIds) {
    notifySession(sid)
  }
}

/**
 * 读取指定会话当前的流式预览载荷快照（无预览时返回 null）。
 */
export function getChatStreamPreview(sessionId: string): ChatStreamPreviewPayload | null {
  if (!sessionId) return null
  return slots.get(sessionId)?.payload ?? null
}

/**
 * 订阅指定会话的流式预览变更（仅在该 sessionId 槽位更新时触发）。
 */
export function subscribeChatStreamPreview(
  sessionId: string,
  listener: () => void
): () => void {
  if (!sessionId) {
    globalListeners.add(listener)
    return () => {
      globalListeners.delete(listener)
    }
  }
  let scoped = sessionListeners.get(sessionId)
  if (!scoped) {
    scoped = new Set()
    sessionListeners.set(sessionId, scoped)
  }
  scoped.add(listener)
  return () => {
    const current = sessionListeners.get(sessionId)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) {
      sessionListeners.delete(sessionId)
    }
  }
}

function getServerSnapshot(): ChatStreamPreviewPayload | null {
  return null
}

export interface ChatStreamPreviewProps {
  sessionId: string
  isGroup?: boolean
  resolveGroupAvatar?: (characterId: string) => string
  renderSingleAvatar?: () => React.ReactNode
  fallbackAvatar?: React.ReactNode
}

/**
 * 独立订阅指定会话流式预览状态的轻量气泡组件。
 * 流式吐字期间仅本组件重绘，ChatRoom、历史消息列表与其他会话 0 重绘。
 */
export const ChatStreamPreview: React.FC<ChatStreamPreviewProps> = React.memo(
  function ChatStreamPreview({
    sessionId,
    isGroup,
    resolveGroupAvatar,
    renderSingleAvatar,
    fallbackAvatar,
  }) {
    const subscribe = useCallback(
      (listener: () => void) => subscribeChatStreamPreview(sessionId, listener),
      [sessionId]
    )
    const getSnapshot = useCallback(
      () => getChatStreamPreview(sessionId),
      [sessionId]
    )
    const preview = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)

    if (!preview) {
      return null
    }

    const hasGroupParts = Boolean(isGroup && preview.parts && preview.parts.length > 0)
    const hasSingleTexts = Boolean(!hasGroupParts && preview.texts && preview.texts.length > 0)

    if (!hasGroupParts && !hasSingleTexts) {
      return null
    }

    return (
      <div className="chat-stream-preview" data-ui="stream-preview">
        {hasGroupParts
          ? preview.parts!.map((part, i) => {
              const avatarUrl = resolveGroupAvatar ? resolveGroupAvatar(part.characterId) : ''
              const isLastPart = i === (preview.parts?.length ?? 0) - 1
              return part.texts.map((segText, j) => {
                const isTyping = isLastPart && j === part.texts.length - 1
                return (
                  <div key={`stream-${part.characterId}-${i}-${j}`} className="chat-msg-wrapper" data-role="assistant">
                    <div className="chat-msg-avatar flex flex-col items-center gap-1 shrink-0">
                      <div className="w-[40px] h-[40px] rounded-[20px] bg-[var(--c-input)] overflow-hidden">
                        {avatarUrl ? (
                          <img src={avatarUrl} className="w-full h-full object-cover" alt="" decoding="async" />
                        ) : (
                          fallbackAvatar
                        )}
                      </div>
                    </div>
                    <div className="chat-msg-content-wrap flex flex-col min-w-0 max-w-[70%]">
                      <span className="chat-group-sender-name">{part.characterName}</span>
                      <div className="chat-bubble-role-assistant chat-stream-bubble break-words rounded-md px-3 py-2">
                        <div className="chat-stream-text whitespace-pre-wrap break-words">{segText}</div>
                        {isTyping && <span className="chat-stream-cursor" aria-hidden="true" />}
                      </div>
                    </div>
                  </div>
                )
              })
            })
          : preview.texts!.map((segText, j) => {
              const isTyping = j === (preview.texts?.length ?? 0) - 1
              return (
                <div key={`stream-seg-${j}`} className="chat-msg-wrapper" data-role="assistant">
                  <div className="chat-msg-avatar flex flex-col items-center gap-1 shrink-0">
                    {renderSingleAvatar ? renderSingleAvatar() : fallbackAvatar}
                  </div>
                  <div className="chat-msg-content-wrap flex flex-col min-w-0 max-w-[70%]">
                    <div className="chat-bubble-role-assistant chat-stream-bubble break-words rounded-md px-3 py-2">
                      <div className="chat-stream-text whitespace-pre-wrap break-words">{segText}</div>
                      {isTyping && <span className="chat-stream-cursor" aria-hidden="true" />}
                    </div>
                  </div>
                </div>
              )
            })}
      </div>
    )
  }
)
