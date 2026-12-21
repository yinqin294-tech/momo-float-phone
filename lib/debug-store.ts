// lib/debug-store.ts
// Lightweight global store: ChatRoom writes current session+messages, DebugPromptPanel reads.

import type { ChatSession, ChatMessage } from "./chat-storage";
import type { LLMContentPart } from "./llm-prompt-assembler";
import { kvGet } from "./kv-db";

const CHAT_SETTINGS_KEY = "ai_phone_chat_settings_v1";
const LOW_MEMORY_DEBUG_MSG_CHARS = 2000;
const LOW_MEMORY_DEBUG_TOTAL_CHARS = 24_000;
const LOW_MEMORY_DEBUG_TOOL_DESC_CHARS = 200;

function isLowMemoryModeForDebug(): boolean {
    if (typeof window === "undefined") return true;
    try {
        const raw = kvGet(CHAT_SETTINGS_KEY);
        if (!raw) return true;
        const parsed = JSON.parse(raw) as { lowMemoryProtectionEnabled?: unknown };
        return parsed?.lowMemoryProtectionEnabled !== false;
    } catch {
        return true;
    }
}

function truncateDebugText(text: string, limit: number): string {
    if (text.length <= limit) return text;
    return `${text.slice(0, limit)}\n…[低内存保护截断：原文共 ${text.length} 字符，关闭低内存模式可查看完整 Prompt]`;
}

function measureDebugContentChars(content: string | LLMContentPart[]): number {
    if (typeof content === "string") return content.length;
    if (!Array.isArray(content)) return 0;
    let total = 0;
    for (const part of content) {
        if (part.type === "text" && typeof part.text === "string") total += part.text.length;
        else if (part.type === "image_url" && typeof part.image_url?.url === "string") total += part.image_url.url.length;
    }
    return total;
}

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

// 剥离视觉多模态消息中体积庞大的 Base64 image_url；低内存模式下额外做文字截断保护，
// 防止 2964 历史等超大 Prompt 被全局调试快照钉死在堆上无法 GC（普通模式保持完整 Prompt 供调试查看）。
function sanitizeDebugContent(content: string | LLMContentPart[], lowMemory: boolean): string | LLMContentPart[] {
    if (typeof content === "string") {
        return lowMemory ? truncateDebugText(content, LOW_MEMORY_DEBUG_MSG_CHARS) : content;
    }
    if (!Array.isArray(content)) return content;
    let changed = false;
    const next = content.map((part) => {
        if (part.type === "image_url" && typeof part.image_url?.url === "string") {
            const url = part.image_url.url;
            if (url.startsWith("data:") || url.length > 512) {
                changed = true;
                const kb = Math.max(1, Math.round(url.length / 1024));
                return {
                    ...part,
                    image_url: {
                        ...part.image_url,
                        url: `[base64 image omitted: ~${kb}KB]`,
                    },
                };
            }
        } else if (lowMemory && part.type === "text" && typeof part.text === "string" && part.text.length > LOW_MEMORY_DEBUG_MSG_CHARS) {
            changed = true;
            return {
                ...part,
                text: truncateDebugText(part.text, LOW_MEMORY_DEBUG_MSG_CHARS),
            };
        }
        return part;
    });
    return changed ? next : content;
}

function sanitizeDebugPromptSnapshot(snapshot: DebugPromptSnapshot): DebugPromptSnapshot {
    const lowMemory = isLowMemoryModeForDebug();
    if (!Array.isArray(snapshot.messages) || snapshot.messages.length === 0) return snapshot;
    let changed = false;
    let nextMessages = snapshot.messages.map((message) => {
        const sanitized = sanitizeDebugContent(message.content, lowMemory);
        if (sanitized !== message.content) {
            changed = true;
            return { ...message, content: sanitized };
        }
        return message;
    });

    if (lowMemory && nextMessages.length > 1) {
        const totalChars = nextMessages.reduce((sum, message) => sum + measureDebugContentChars(message.content), 0);
        if (totalChars > LOW_MEMORY_DEBUG_TOTAL_CHARS) {
            const first = nextMessages[0];
            const tail: typeof nextMessages = [];
            let usedChars = measureDebugContentChars(first.content);
            for (let index = nextMessages.length - 1; index >= 1; index -= 1) {
                const msg = nextMessages[index];
                const len = measureDebugContentChars(msg.content);
                if (usedChars + len > LOW_MEMORY_DEBUG_TOTAL_CHARS && tail.length > 0) break;
                tail.push(msg);
                usedChars += len;
            }
            tail.reverse();
            const omittedCount = nextMessages.length - 1 - tail.length;
            if (omittedCount > 0) {
                changed = true;
                nextMessages = [
                    first,
                    {
                        role: "system",
                        content: `…[低内存保护：已省略中间 ${omittedCount} 条消息以释放内存，关闭低内存模式可查看完整 Prompt]`,
                        marker: "low-memory-truncated",
                    },
                    ...tail,
                ];
            }
        }
    }

    let nextTools = snapshot.tools;
    if (lowMemory && Array.isArray(snapshot.tools) && snapshot.tools.length > 0) {
        let toolsChanged = false;
        const trimmedTools = snapshot.tools.map((tool) => {
            if (tool.description && tool.description.length > LOW_MEMORY_DEBUG_TOOL_DESC_CHARS) {
                toolsChanged = true;
                return {
                    ...tool,
                    description: `${tool.description.slice(0, LOW_MEMORY_DEBUG_TOOL_DESC_CHARS)}…`,
                };
            }
            return tool;
        });
        if (toolsChanged) {
            changed = true;
            nextTools = trimmedTools;
        }
    }

    return changed ? { ...snapshot, messages: nextMessages, tools: nextTools } : snapshot;
}

export function setDebugPromptSnapshot(snapshot: DebugPromptSnapshot): void {
    _promptSnapshot = sanitizeDebugPromptSnapshot(snapshot);
    _promptListeners.forEach(fn => fn());
}

export function clearDebugPromptSnapshot(): void {
    if (_promptSnapshot === null) return;
    _promptSnapshot = null;
    _promptListeners.forEach(fn => fn());
}

export function getDebugPromptSnapshot(): DebugPromptSnapshot | null {
    return _promptSnapshot;
}

export function subscribeDebugPromptSnapshot(fn: () => void): () => void {
    _promptListeners.add(fn);
    return () => { _promptListeners.delete(fn); };
}
