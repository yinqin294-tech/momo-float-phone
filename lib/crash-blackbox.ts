// lib/crash-blackbox.ts
// 极简「全局崩溃黑匣子」：
// - 直接同步写独立 localStorage key（绝不走 kv-db 异步压缩队列），保证 iOS WebKit Jetsam 强杀瞬间轨迹不丢失；
// - 固定滚动保留最近 15 条，总占用 < 3 KB，单次写入 < 0.2ms；
// - 下次启动检测上次是否正常退出（clean_exit / page_hide），若非正常退出则保留死前最后 15 条轨迹供诊断页查看与一键复制。

export type BlackboxEntry = {
    /** 毫秒时间戳 Date.now() */
    t: number;
    /** 阶段/事件标识，例如 boot:hydrate_kv / chat:gen_start / group:mem_done */
    step: string;
    /** 极简体积或上下文摘要（<= 120 字符） */
    meta?: string;
};

export type CrashBlackboxSnapshot = {
    sessionId: string;
    startedAt: number;
    entries: BlackboxEntry[];
    /** 上一次会话是否疑似异常强杀（未记录 clean_exit / page_hide） */
    abnormalPrevExit: boolean;
    /** 若上次异常退出，保留死前最后最多 15 条轨迹 */
    prevCrashEntries: BlackboxEntry[];
    /** 上次异常退出前的最后一步 */
    prevCrashLastStep?: string;
    /** 上次异常退出前的最后时间戳 */
    prevCrashAt?: number;
};

const BLACKBOX_STORAGE_KEY = "ai_phone_crash_blackbox_v1";
const MAX_BLACKBOX_ENTRIES = 15;
const MAX_META_CHARS = 120;
const CLEAN_EXIT_STEPS = new Set(["clean_exit", "page_hide"]);

let _initialized = false;
let _state: CrashBlackboxSnapshot | null = null;

function createSessionId(): string {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function sanitizeStep(step: string): string {
    return String(step || "unknown").replace(/[\r\n]+/g, " ").trim().slice(0, 64) || "unknown";
}

function sanitizeMeta(meta?: string): string | undefined {
    if (!meta) return undefined;
    const clean = String(meta).replace(/[\r\n]+/g, " ").trim();
    if (!clean) return undefined;
    return clean.length > MAX_META_CHARS ? `${clean.slice(0, MAX_META_CHARS - 1)}…` : clean;
}

function readRawFromStorage(): CrashBlackboxSnapshot | null {
    if (typeof window === "undefined") return null;
    try {
        const raw = window.localStorage.getItem(BLACKBOX_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<CrashBlackboxSnapshot> | null;
        if (!parsed || typeof parsed !== "object") return null;
        const entries = Array.isArray(parsed.entries)
            ? parsed.entries
                .filter((item): item is BlackboxEntry => Boolean(item && typeof item.t === "number" && typeof item.step === "string"))
                .slice(-MAX_BLACKBOX_ENTRIES)
            : [];
        const prevCrashEntries = Array.isArray(parsed.prevCrashEntries)
            ? parsed.prevCrashEntries
                .filter((item): item is BlackboxEntry => Boolean(item && typeof item.t === "number" && typeof item.step === "string"))
                .slice(-MAX_BLACKBOX_ENTRIES)
            : [];
        return {
            sessionId: typeof parsed.sessionId === "string" && parsed.sessionId ? parsed.sessionId : createSessionId(),
            startedAt: typeof parsed.startedAt === "number" && Number.isFinite(parsed.startedAt) ? parsed.startedAt : Date.now(),
            entries,
            abnormalPrevExit: parsed.abnormalPrevExit === true,
            prevCrashEntries,
            prevCrashLastStep: typeof parsed.prevCrashLastStep === "string" ? parsed.prevCrashLastStep : undefined,
            prevCrashAt: typeof parsed.prevCrashAt === "number" ? parsed.prevCrashAt : undefined,
        };
    } catch {
        return null;
    }
}

function persistState(state: CrashBlackboxSnapshot): void {
    if (typeof window === "undefined") return;
    try {
        window.localStorage.setItem(BLACKBOX_STORAGE_KEY, JSON.stringify(state));
    } catch {
        // localStorage 满或隐私模式受限时静默降级，绝不影响主流程
    }
}

function ensureState(): CrashBlackboxSnapshot {
    if (_state) return _state;
    const loaded = readRawFromStorage();
    if (loaded) {
        _state = loaded;
        return _state;
    }
    _state = {
        sessionId: createSessionId(),
        startedAt: Date.now(),
        entries: [],
        abnormalPrevExit: false,
        prevCrashEntries: [],
    };
    return _state;
}

function detectDeviceBrief(): string {
    if (typeof window === "undefined" || typeof navigator === "undefined") return "ssr";
    const ua = navigator.userAgent || "";
    const isIOS = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const isAndroid = /Android/i.test(ua);
    const os = isIOS ? "iOS" : isAndroid ? "Android" : "Desktop";
    const nav = navigator as Navigator & { standalone?: boolean };
    const standalone = Boolean(nav.standalone) || window.matchMedia?.("(display-mode: standalone)").matches;
    return `${os}${standalone ? "/PWA" : "/Web"} ${window.innerWidth}x${window.innerHeight}`;
}

/**
 * 在应用启动时调用一次（幂等）：
 * - 检查上次会话最后一条是否为正常退出（clean_exit / page_hide）；
 * - 若上次异常中断，保留死前最后 15 条轨迹并置位 abnormalPrevExit；
 * - 注册 pagehide / beforeunload 正常退出标记。
 */
export function initCrashBlackbox(): CrashBlackboxSnapshot {
    if (typeof window === "undefined") {
        return ensureState();
    }
    if (_initialized && _state) return _state;
    _initialized = true;

    const prev = readRawFromStorage();
    const prevEntries = prev?.entries ?? [];
    const lastPrev = prevEntries[prevEntries.length - 1];
    const wasAbnormal = Boolean(lastPrev && !CLEAN_EXIT_STEPS.has(lastPrev.step));

    const now = Date.now();
    const nextState: CrashBlackboxSnapshot = {
        sessionId: createSessionId(),
        startedAt: now,
        entries: [{ t: now, step: "session_start", meta: sanitizeMeta(detectDeviceBrief()) }],
        // 若本次未检测到新崩溃，仍保留之前尚未被用户清空的上次崩溃现场，方便二次打开设置查看
        abnormalPrevExit: wasAbnormal || Boolean(prev?.abnormalPrevExit),
        prevCrashEntries: wasAbnormal ? prevEntries.slice(-MAX_BLACKBOX_ENTRIES) : (prev?.prevCrashEntries ?? []).slice(-MAX_BLACKBOX_ENTRIES),
        prevCrashLastStep: wasAbnormal ? lastPrev.step : prev?.prevCrashLastStep,
        prevCrashAt: wasAbnormal ? lastPrev.t : prev?.prevCrashAt,
    };

    _state = nextState;
    persistState(nextState);

    window.addEventListener("pagehide", (event) => {
        recordBlackbox("page_hide", event.persisted ? "bfcache" : "unload");
    });
    window.addEventListener("beforeunload", () => {
        recordBlackbox("clean_exit", "beforeunload");
    });

    return nextState;
}

/** 同步写入一条轨迹（滚动保留最近 15 条，异常时静默跳过）。 */
export function recordBlackbox(step: string, meta?: string): void {
    if (typeof window === "undefined") return;
    const state = ensureState();
    const cleanStep = sanitizeStep(step);
    const cleanMeta = sanitizeMeta(meta);
    const entry: BlackboxEntry = cleanMeta
        ? { t: Date.now(), step: cleanStep, meta: cleanMeta }
        : { t: Date.now(), step: cleanStep };
    state.entries.push(entry);
    if (state.entries.length > MAX_BLACKBOX_ENTRIES) {
        state.entries.splice(0, state.entries.length - MAX_BLACKBOX_ENTRIES);
    }
    persistState(state);
}

/** 读取当前黑匣子完整快照（优先同步内存状态，兜底读 localStorage）。 */
export function readCrashBlackboxSnapshot(): CrashBlackboxSnapshot {
    const state = _state ?? ensureState();
    return {
        ...state,
        entries: [...state.entries],
        prevCrashEntries: [...state.prevCrashEntries],
    };
}

/** 清空历史崩溃告警与当前轨迹（保留当前会话标识）。 */
export function clearCrashBlackbox(): CrashBlackboxSnapshot {
    const now = Date.now();
    const nextState: CrashBlackboxSnapshot = {
        sessionId: _state?.sessionId || createSessionId(),
        startedAt: _state?.startedAt || now,
        entries: [{ t: now, step: "blackbox_cleared" }],
        abnormalPrevExit: false,
        prevCrashEntries: [],
    };
    _state = nextState;
    persistState(nextState);
    return readCrashBlackboxSnapshot();
}

function formatEntryLine(entry: BlackboxEntry, index: number): string {
    const d = new Date(entry.t);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ss = String(d.getSeconds()).padStart(2, "0");
    const ms = String(d.getMilliseconds()).padStart(3, "0");
    const idx = String(index + 1).padStart(2, "0");
    return `${idx}. [${hh}:${mm}:${ss}.${ms}] ${entry.step}${entry.meta ? ` | ${entry.meta}` : ""}`;
}

/** 生成纯文本诊断报告，供用户一键复制反馈。 */
export function formatCrashBlackboxReport(snapshotInput?: CrashBlackboxSnapshot): string {
    const snap = snapshotInput ?? readCrashBlackboxSnapshot();
    const lines: string[] = [
        "=== AI虚拟手机 · 全局崩溃黑匣子报告 ===",
        `设备环境：${detectDeviceBrief()}`,
        `当前会话：${snap.sessionId}（启动于 ${new Date(snap.startedAt).toLocaleString()}）`,
        `上次异常退出：${snap.abnormalPrevExit ? `是（最后一步：${snap.prevCrashLastStep || "未知"} @ ${snap.prevCrashAt ? new Date(snap.prevCrashAt).toLocaleString() : "-"}）` : "否"}`,
    ];

    if (snap.prevCrashEntries.length > 0) {
        lines.push("", `--- 上次异常退出前最后 ${snap.prevCrashEntries.length} 条轨迹 ---`);
        snap.prevCrashEntries.forEach((entry, idx) => lines.push(formatEntryLine(entry, idx)));
    }

    lines.push("", `--- 当前会话最近 ${snap.entries.length} 条轨迹 ---`);
    if (snap.entries.length === 0) {
        lines.push("（暂无记录）");
    } else {
        snap.entries.forEach((entry, idx) => lines.push(formatEntryLine(entry, idx)));
    }

    return lines.join("\n");
}
