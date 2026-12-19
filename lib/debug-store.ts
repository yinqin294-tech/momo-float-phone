// lib/debug-store.ts
// Lightweight global store: ChatRoom writes current session+messages, DebugPromptPanel reads.

import type { ChatSession, ChatMessage } from "./chat-storage";
import type { LLMContentPart } from "./llm-prompt-assembler";

export type DebugChatState = { session: ChatSession; messages: ChatMessage[] } | null;
export type DebugPromptSnapshot = {
    id: string;
    timestamp: string;
    requestKind: "completion" | "native-tools" | "native-tools-stream";
    provider: string;
    providerKind: string;
    model: string;
    appId: string;
    appTags?: string[];
    sessionId?: string;
    characterName?: string;
    presetName?: string;
    messages: { role: string; content: string | LLMContentPart[]; marker?: string }[];
    tools?: { name: string; description?: string }[];
};

let _state: DebugChatState = null;
const _listeners = new Set<() => void>();
let _promptSnapshot: DebugPromptSnapshot | null = null;
const _promptListeners = new Set<() => void>();

// 低内存保护：仅保留最近 40 条消息供调试面板查看，避免全局 store 长期持有旧会话全量消息引用导致无法 GC。
const DEBUG_CHAT_MAX_MESSAGES = 40;

export function setDebugChatState(s: DebugChatState): void {
    if (s && Array.isArray(s.messages) && s.messages.length > DEBUG_CHAT_MAX_MESSAGES) {
        _state = {
            session: s.session,
            messages: s.messages.slice(-DEBUG_CHAT_MAX_MESSAGES),
        };
    } else {
        _state = s;
    }
    _listeners.forEach(fn => fn());
}

export function clearDebugChatState(): void {
    if (_state === null) return;
    _state = null;
    _listeners.forEach(fn => fn());
}

export function getDebugChatState(): DebugChatState {
    return _state;
}

export function subscribeDebugChatState(fn: () => void): () => void {
    _listeners.add(fn);
    return () => { _listeners.delete(fn); };
}

export function setDebugPromptSnapshot(snapshot: DebugPromptSnapshot): void {
    _promptSnapshot = snapshot;
    _promptListeners.forEach(fn => fn());
}

export function getDebugPromptSnapshot(): DebugPromptSnapshot | null {
    return _promptSnapshot;
}

export function subscribeDebugPromptSnapshot(fn: () => void): () => void {
    _promptListeners.add(fn);
    return () => { _promptListeners.delete(fn); };
}
