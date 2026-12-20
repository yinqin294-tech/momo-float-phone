'use client'

import React, { useSyncExternalStore } from 'react'

/**
 * 独立流式回复外部 Store + 隔离渲染组件
 *
 * 目标：流式吐字期间不再通过 ChatRoom 根组件的 useState 高频 setState，
 * 避免带动 9000 行 ChatRoom 与历史消息列表每 16ms 全量 diff。
 * 通过 useSyncExternalStore 仅重绘本轻量预览节点，并按低内存保护模式做 100ms / 50ms 节流。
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

const EMPTY_STATE: ChatStreamPreviewState = Object.freeze({
  sessionId: '',
  payload: null,
})

let currentState: ChatStreamPreviewState = EMPTY_STATE
let pendingState: ChatStreamPreviewState | null = null
let throttleTimer: ReturnType<typeof setTimeout> | null = null
let lastEmitAt = 0

const listeners = new Set<() => void>()

function emitNow(next: ChatStreamPreviewState) {
  currentState = next
  lastEmitAt = Date.now()
  listeners.forEach((listener) => {
    try {
      listener()
    } catch {
      // ignore listener errors
    }
  })
}

/**
 * 更新流式预览载荷（带节流）。
 * lowMemoryProtection 为 true 时按 100ms 节流，否则按 50ms 节流。
 */
export function updateChatStreamPreview(
  sessionId: string,
  payload: ChatStreamPreviewPayload | null,
  lowMemoryProtection = true
): void {
  if (!payload || (!payload.texts?.length && !payload.parts?.length)) {
    clearChatStreamPreview(sessionId)
    return
  }

  const next: ChatStreamPreviewState = {
    sessionId,
    payload,
  }

  const intervalMs = lowMemoryProtection ? 100 : 50
  const now = Date.now()
  const elapsed = now - lastEmitAt

  if (elapsed >= intervalMs && throttleTimer === null) {
    pendingState = null
    emitNow(next)
    return
  }

  pendingState = next
  if (throttleTimer === null) {
    const waitMs = Math.max(16, intervalMs - elapsed)
    throttleTimer = setTimeout(() => {
      throttleTimer = null
      if (pendingState) {
        const toEmit = pendingState
        pendingState = null
        emitNow(toEmit)
      }
    }, waitMs)
  }
}

/**
 * 立即清空流式预览（回复完成、报错或切换会话时调用）。
 */
export function clearChatStreamPreview(sessionId?: string): void {
  if (sessionId && currentState.sessionId && currentState.sessionId !== sessionId) {
    if (pendingState && pendingState.sessionId === sessionId) {
      pendingState = null
    }
    return
  }
  if (throttleTimer !== null) {
    clearTimeout(throttleTimer)
    throttleTimer = null
  }
  pendingState = null
  if (currentState !== EMPTY_STATE) {
    emitNow(EMPTY_STATE)
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): ChatStreamPreviewState {
  return currentState
}

function getServerSnapshot(): ChatStreamPreviewState {
  return EMPTY_STATE
}

export interface ChatStreamPreviewProps {
  sessionId: string
  isGroup?: boolean
  resolveGroupAvatar?: (characterId: string) => string
  renderSingleAvatar?: () => React.ReactNode
  fallbackAvatar?: React.ReactNode
}

/**
 * 独立订阅流式预览状态的轻量气泡组件。
 * 流式吐字期间仅本组件重绘，ChatRoom 与历史消息列表 0 重绘。
 */
export const ChatStreamPreview: React.FC<ChatStreamPreviewProps> = React.memo(
  function ChatStreamPreview({
    sessionId,
    isGroup,
    resolveGroupAvatar,
    renderSingleAvatar,
    fallbackAvatar,
  }) {
    const state = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
    const preview = state.sessionId === sessionId ? state.payload : null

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
