// lib/api-log-store.ts
// 底层模型调用日志存储（独立模块，避免 chat-engine ↔ api-helpers 循环依赖）。
// 聊天引擎（整段/流式/原生工具）与 simpleLLMCall（记忆总结、朋友圈、日历等
// 通用 LLM 调用）共用这份日志，统一在「底层调用大模型日志」面板查看。

import { kvGet, kvSet, kvRemove, registerKvMigration } from "./kv-db";
import { recordBlackbox } from "./crash-blackbox";
import { isChatGenerationOrLlmBusy, subscribeChatLlmIdle } from "./world-llm-queue";

export type DebugInfo = {
    id: string;
    characterName?: string;
    model?: string;
    messages: { role: string; content: string; marker?: string }[];
    rawResponse: string;
    timestamp: string;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    /** 模型思维链（reasoning/CoT）原文，独立于回复内容存储，避免被清洗吞掉 */
    reasoning?: string;
    /** 调用来源：chat=聊天引擎、background=simpleLLMCall 后台功能（具体功能名看 characterName 标签）、qa=工坊答疑引擎 */
    source?: "chat" | "background" | "qa";
    /** 归属通道：qa 进工坊专用环，其余进底层调用日志环。分流只认这个显式字段，不看角色名 */
    channel?: "chat" | "qa";
};

// 底层调用日志环容量。原为 50：聊天请求与 18 处 simpleLLMCall 后台调用（记忆总结、
// NPC 生成、剧情、地图等）共享一个环，用户想看自己刚才那次聊天时很容易已被后台调用
// 挤掉，因此扩容；配合单条截断与体积预算控制总占用。
const MAX_API_LOGS = 150;
const MAX_API_LOGS_LOW_MEMORY = 15;
// 工坊环容量：只有答疑引擎写入，量小，维持原值。
const MAX_QA_API_LOGS = 50;
// 单环序列化字符预算：超预算时从最旧开始丢弃，控制 IndexedDB 常驻体积与序列化开销。
// 普通模式 8MB / 150 条；低内存保护模式进一步收紧到 256KB / 15 条，
// 显著压缩 _logsMemoryCache + kv-db._cache 双份常驻与 gzip 落盘峰值，防 iOS 闪退。
const MAX_API_LOGS_SERIALIZED_CHARS = 8 * 1024 * 1024;
const MAX_API_LOGS_SERIALIZED_CHARS_LOW_MEMORY = 256 * 1024;
const MAX_QA_LOGS_SERIALIZED_CHARS = 1024 * 1024;
// 单条文本截断上限：低内存保护模式进一步收紧，防止多路并发生成时把超长 Prompt 滞留在内存。
const MAX_LOG_MESSAGE_CHARS = 4000;
const MAX_LOG_MESSAGE_CHARS_LOW_MEMORY = 1200;
const MAX_LOG_MESSAGES_TOTAL_CHARS = 96_000;
const MAX_LOG_MESSAGES_TOTAL_CHARS_LOW_MEMORY = 12_000;
const MAX_LOG_RESPONSE_CHARS = 8000;
const MAX_LOG_RESPONSE_CHARS_LOW_MEMORY = 3000;
const MAX_LOG_METADATA_CHARS = 200;

const API_LOGS_KEY = "ai_phone_api_logs_v1";
// 工坊（QA 助手）专用调用记录：与聊天/记忆等底层调用日志彻底隔离，
// 只在工坊界面右上角「调用记录」里查看，绝不混进聊天页的「底层调用大模型日志」。
const QA_LOGS_KEY = "ai_phone_qa_api_logs_v1";
const CHAT_SETTINGS_KEY = "ai_phone_chat_settings_v1";
registerKvMigration(API_LOGS_KEY);
registerKvMigration(QA_LOGS_KEY);

/** 读取低内存保护开关（直接查 KV，避免与 chat-storage 形成循环依赖；默认开启） */
function isLowMemoryModeForLogs(): boolean {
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

// 内存缓存 + 延迟异步空闲落盘：避免每次 AI 回复完成瞬间对数 MB 日志做同步 JSON.parse + JSON.stringify + gzip，
// 消除 iOS WebKit 40-60MB 堆内存尖峰。
const _logsMemoryCache = new Map<string, DebugInfo[]>();
const _entrySizeCache = new WeakMap<DebugInfo, number>();
const _flushTimers = new Map<string, ReturnType<typeof setTimeout>>();
const _idleFlushHandles = new Map<string, number>();
// 推迟至 4s + requestIdleCallback，彻底错开群聊消息批量落盘与气泡显现窗口
const LOG_FLUSH_DELAY_MS = 4000;

function _loadLogs(key: string): DebugInfo[] {
    const cached = _logsMemoryCache.get(key);
    if (cached) return cached;
    try {
        const raw = typeof window !== "undefined" ? kvGet(key) : null;
        if (!raw) {
            _logsMemoryCache.set(key, []);
            return _logsMemoryCache.get(key)!;
        }
        const parsed: unknown = JSON.parse(raw);
        let list = Array.isArray(parsed) ? parsed as DebugInfo[] : [];
        // 低内存模式下首次读入存量超标日志时立即按新上限裁剪并择机回写，迅速释放双份内存占用
        if (key === API_LOGS_KEY && isLowMemoryModeForLogs() && (list.length > MAX_API_LOGS_LOW_MEMORY || raw.length > MAX_API_LOGS_SERIALIZED_CHARS_LOW_MEMORY)) {
            list = trimLogsForStorage(list, MAX_API_LOGS_LOW_MEMORY, MAX_API_LOGS_SERIALIZED_CHARS_LOW_MEMORY);
            _scheduleSaveLogs(key, list);
        } else {
            _logsMemoryCache.set(key, list);
        }
        return list;
    } catch {
        _logsMemoryCache.set(key, []);
        return _logsMemoryCache.get(key)!;
    }
}

function _cancelIdleFlush(key: string): void {
    const idleId = _idleFlushHandles.get(key);
    if (idleId !== undefined) {
        _idleFlushHandles.delete(key);
        if (typeof window !== "undefined" && typeof window.cancelIdleCallback === "function") {
            window.cancelIdleCallback(idleId);
        }
    }
}

const _deferredBusyKeys = new Set<string>();
let _idleFlushBound = false;

function _ensureIdleFlushSubscription(): void {
    if (_idleFlushBound) return;
    _idleFlushBound = true;
    subscribeChatLlmIdle(() => {
        if (_deferredBusyKeys.size === 0) return;
        const keys = Array.from(_deferredBusyKeys);
        _deferredBusyKeys.clear();
        for (const key of keys) {
            const logs = _logsMemoryCache.get(key);
            if (logs) _scheduleSaveLogs(key, logs, 1800);
        }
    });
}

function _flushLogsNow(key: string, force = false): void {
    const timer = _flushTimers.get(key);
    if (timer !== undefined) {
        clearTimeout(timer);
        _flushTimers.delete(key);
    }
    _cancelIdleFlush(key);
    const logs = _logsMemoryCache.get(key);
    if (!logs) return;

    // 低内存保护：非退出/切后台强制落盘时，只要仍有活跃聊天/自定义 App 生成在跑，
    // 推迟 JSON.stringify + gzip 落盘直至全部生成空闲，避免瞬时双倍/多倍堆拷贝峰值。
    if (!force && key === API_LOGS_KEY && isLowMemoryModeForLogs() && isChatGenerationOrLlmBusy()) {
        _deferredBusyKeys.add(key);
        _ensureIdleFlushSubscription();
        _scheduleSaveLogs(key, logs, 3000);
        return;
    }
    _deferredBusyKeys.delete(key);

    try {
        const serialized = JSON.stringify(logs);
        if (logs.length > 0) {
            recordBlackbox(
                "log:flush",
                `k=${key === QA_LOGS_KEY ? "qa" : "api"},n=${logs.length},kb=${Math.round(serialized.length / 1024)}`,
            );
        }
        kvSet(key, serialized);
    } catch { /* 日志失败不影响主流程 */ }
}

function _scheduleSaveLogs(key: string, logs: DebugInfo[], delayMs = LOG_FLUSH_DELAY_MS): void {
    _logsMemoryCache.set(key, logs);
    const existing = _flushTimers.get(key);
    if (existing !== undefined) {
        clearTimeout(existing);
    }
    _cancelIdleFlush(key);
    const timer = setTimeout(() => {
        _flushTimers.delete(key);
        if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
            const idleId = window.requestIdleCallback(() => {
                _idleFlushHandles.delete(key);
                _flushLogsNow(key, false);
            }, { timeout: 2500 });
            _idleFlushHandles.set(key, idleId);
        } else {
            _flushLogsNow(key, false);
        }
    }, delayMs);
    _flushTimers.set(key, timer);
}

if (typeof window !== "undefined") {
    const flushAllPendingLogs = () => {
        const keys = new Set<string>([
            ...Array.from(_flushTimers.keys()),
            ...Array.from(_idleFlushHandles.keys()),
            ...Array.from(_deferredBusyKeys.values()),
        ]);
        for (const key of keys) {
            _flushLogsNow(key, true);
        }
    };
    window.addEventListener("pagehide", flushAllPendingLogs);
    if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", () => {
            if (document.visibilityState === "hidden") {
                flushAllPendingLogs();
            }
        });
    }
}

function truncateForLog(text: string, limit: number): string {
    if (text.length <= limit) return text;
    return `${text.slice(0, limit)}\n…[日志截断：原文共 ${text.length} 字符]`;
}

function truncateMessagesForLog(messages: DebugInfo["messages"], lowMemory: boolean): DebugInfo["messages"] {
    const maxMsgChars = lowMemory ? MAX_LOG_MESSAGE_CHARS_LOW_MEMORY : MAX_LOG_MESSAGE_CHARS;
    const maxTotalChars = lowMemory ? MAX_LOG_MESSAGES_TOTAL_CHARS_LOW_MEMORY : MAX_LOG_MESSAGES_TOTAL_CHARS;
    const truncated = messages.map(message => ({
        ...message,
        content: truncateForLog(message.content, maxMsgChars),
    }));
    const totalChars = truncated.reduce((sum, message) => sum + message.content.length, 0);
    if (totalChars <= maxTotalChars || truncated.length <= 1) return truncated;

    // 首条通常是系统提示，保留它和尽可能多的最新上下文；中间历史用一条说明代替。
    const first = truncated[0];
    const tail: DebugInfo["messages"] = [];
    let usedChars = first.content.length;
    for (let index = truncated.length - 1; index >= 1; index -= 1) {
        const message = truncated[index];
        if (usedChars + message.content.length > maxTotalChars) break;
        tail.push(message);
        usedChars += message.content.length;
    }
    tail.reverse();
    const omittedCount = truncated.length - 1 - tail.length;
    return [
        first,
        ...(omittedCount > 0 ? [{
            role: "system",
            content: `…[日志截断：省略 ${omittedCount} 条中间消息]`,
            marker: "log-truncated",
        }] : []),
        ...tail,
    ];
}

function truncateEntryForLog(entry: Omit<DebugInfo, "id" | "timestamp">, lowMemory: boolean): Omit<DebugInfo, "id" | "timestamp"> {
    const maxRespChars = lowMemory ? MAX_LOG_RESPONSE_CHARS_LOW_MEMORY : MAX_LOG_RESPONSE_CHARS;
    return {
        ...entry,
        characterName: entry.characterName !== undefined
            ? truncateForLog(entry.characterName, MAX_LOG_METADATA_CHARS)
            : undefined,
        model: entry.model !== undefined ? truncateForLog(entry.model, MAX_LOG_METADATA_CHARS) : undefined,
        messages: truncateMessagesForLog(entry.messages, lowMemory),
        rawResponse: truncateForLog(entry.rawResponse, maxRespChars),
        reasoning: entry.reasoning !== undefined ? truncateForLog(entry.reasoning, maxRespChars) : undefined,
    };
}

/**
 * 估算单条日志的序列化字符数并用 WeakMap 缓存（纯算术 O(messages) 零 JSON.stringify 分配），
 * 消除每次 pushApiLog 同步 stringify 150 条历史日志导致的内存尖峰与主线程阻塞。
 */
function estimateLogEntrySerializedChars(entry: DebugInfo): number {
    const cached = _entrySizeCache.get(entry);
    if (cached !== undefined) return cached;
    let chars = 120; // id / timestamp / model / source / channel / usage 及 JSON 骨架开销
    if (entry.characterName) chars += entry.characterName.length;
    if (entry.model) chars += entry.model.length;
    if (entry.rawResponse) chars += Math.ceil(entry.rawResponse.length * 1.08);
    if (entry.reasoning) chars += Math.ceil(entry.reasoning.length * 1.08);
    if (Array.isArray(entry.messages)) {
        for (let i = 0; i < entry.messages.length; i += 1) {
            const m = entry.messages[i];
            chars += 40 + (m.role?.length || 0) + (m.marker?.length || 0) + Math.ceil((m.content?.length || 0) * 1.08);
        }
    }
    _entrySizeCache.set(entry, chars);
    return chars;
}

function trimLogsForStorage(logs: DebugInfo[], maxCount: number, maxSerializedChars: number): DebugInfo[] {
    const candidates = logs.slice(-maxCount);
    const newestFirst: DebugInfo[] = [];
    let serializedChars = 2; // []

    for (let index = candidates.length - 1; index >= 0; index -= 1) {
        const entryChars = estimateLogEntrySerializedChars(candidates[index]);
        const separatorChars = newestFirst.length > 0 ? 1 : 0;
        if (serializedChars + separatorChars + entryChars > maxSerializedChars) break;
        newestFirst.push(candidates[index]);
        serializedChars += separatorChars + entryChars;
    }

    return newestFirst.reverse();
}

export function getApiLogs(): DebugInfo[] { return [..._loadLogs(API_LOGS_KEY)]; }
export function clearApiLogs(): void {
    const timer = _flushTimers.get(API_LOGS_KEY);
    if (timer !== undefined) {
        clearTimeout(timer);
        _flushTimers.delete(API_LOGS_KEY);
    }
    _cancelIdleFlush(API_LOGS_KEY);
    _logsMemoryCache.set(API_LOGS_KEY, []);
    try { kvRemove(API_LOGS_KEY); } catch { }
}

/** 工坊专用调用记录（仅工坊 UI 读取，与底层日志完全隔离）。 */
export function getQaApiLogs(): DebugInfo[] { return [..._loadLogs(QA_LOGS_KEY)]; }
export function clearQaApiLogs(): void {
    const timer = _flushTimers.get(QA_LOGS_KEY);
    if (timer !== undefined) {
        clearTimeout(timer);
        _flushTimers.delete(QA_LOGS_KEY);
    }
    _cancelIdleFlush(QA_LOGS_KEY);
    _logsMemoryCache.set(QA_LOGS_KEY, []);
    try { kvRemove(QA_LOGS_KEY); } catch { }
}

/** 追加一条调用日志（id/timestamp 自动生成、超限文本截断），超出数量/体积上限时裁掉最旧的记录。 */
export function pushApiLog(entry: Omit<DebugInfo, "id" | "timestamp">): void {
    // 工坊（QA 助手）的调用单独归档，不进聊天页的底层调用日志。
    // 分流只认显式 channel 字段：角色名恰好叫「工坊」的聊天不会被误扔进工坊记录。
    const isQa = entry.channel === "qa";
    const lowMemory = !isQa && isLowMemoryModeForLogs();
    const key = isQa ? QA_LOGS_KEY : API_LOGS_KEY;
    const maxCount = isQa ? MAX_QA_API_LOGS : (lowMemory ? MAX_API_LOGS_LOW_MEMORY : MAX_API_LOGS);
    const maxSerializedChars = isQa
        ? MAX_QA_LOGS_SERIALIZED_CHARS
        : (lowMemory ? MAX_API_LOGS_SERIALIZED_CHARS_LOW_MEMORY : MAX_API_LOGS_SERIALIZED_CHARS);
    try {
        const logs = _loadLogs(key);
        const newEntry: DebugInfo = {
            ...truncateEntryForLog(entry, lowMemory),
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            timestamp: new Date().toISOString(),
        };
        estimateLogEntrySerializedChars(newEntry);
        logs.push(newEntry);
        const trimmed = trimLogsForStorage(logs, maxCount, maxSerializedChars);
        _scheduleSaveLogs(key, trimmed);
    } catch { /* 日志写入失败不影响主流程 */ }
}
