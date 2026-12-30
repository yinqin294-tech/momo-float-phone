// lib/group-activity.ts
// 双端共享「群接龙」与「群投票」核心模块（聊天 APP 群聊 + 小红书粉丝群）
// 严格按 ownerUserId 隔离存储，对齐默认预设 group_chat_chain_and_poll 协议，
// 提供全链路协议解析/剥离、去重防刷、实时上下文注入与预设开关判定。

import { kvGet, kvSet, registerDynamicPrefix } from "./kv-db";
import type { PresetConfig } from "./settings-types";

export const GROUP_ACTIVITY_KV_PREFIX = "ai_phone_group_activities_v1:";
registerDynamicPrefix(GROUP_ACTIVITY_KV_PREFIX);
export const GROUP_ACTIVITY_UPDATED_EVENT = "ai-phone-group-activity-updated";
export const GROUP_ACTIVITY_PRESET_IDENTIFIER = "group_chat_chain_and_poll";

export const DEFAULT_GROUP_ACTIVITY_PROTOCOL_TEXT = [
  "<group_chat_chain_and_poll>",
  "当群聊或小红书粉丝群中存在进行中的「群接龙」或「群投票」时，你可以按 {{char}} 的真实性格自主决定是否参与（也可选择围观不参与）：",
  "- 参与群接龙：如需在当前接龙下追加或更新自己的条目，请在回复末尾附带隐藏协议标记 [群接龙参与:接龙ID|你的接龙内容]；",
  "- 参与群投票：如需对进行中的投票表态，请在回复末尾附带隐藏协议标记 [群投票参与:投票ID|选项编号（多选用逗号分隔，如1或1,3）]；",
  "- 严禁把协议标记的说明文字讲出来，正常气泡话术里自然接梗即可，系统会自动剥离隐藏协议并更新实时接龙卡片与投票进度条。",
  "</group_chat_chain_and_poll>",
].join("\n");

export type GroupActivityScopeKind = "chat_group" | "xhs_fan_group";
export type GroupActivityActorKind = "user" | "character" | "npc";

export type GroupChainEntry = {
  id: string;
  actorId: string;
  actorName: string;
  actorAvatar?: string;
  actorKind: GroupActivityActorKind;
  content: string;
  createdAt: string;
  updatedAt: string;
};

export type GroupChainRecord = {
  id: string;
  scopeKind: GroupActivityScopeKind;
  scopeId: string;
  ownerUserId: string;
  title: string;
  description?: string;
  exampleItem?: string;
  creatorId: string;
  creatorName: string;
  status: "active" | "closed";
  entries: GroupChainEntry[];
  createdAt: string;
  updatedAt: string;
};

export type GroupPollVoter = {
  actorId: string;
  actorName: string;
  actorAvatar?: string;
  actorKind: GroupActivityActorKind;
  votedAt: string;
};

export type GroupPollOption = {
  id: string;
  index: number; // 1-based，直接对应协议里的选项编号
  label: string;
  voters: GroupPollVoter[];
};

export type GroupPollRecord = {
  id: string;
  scopeKind: GroupActivityScopeKind;
  scopeId: string;
  ownerUserId: string;
  title: string;
  multiSelect: boolean;
  anonymous: boolean;
  deadlineAt?: string;
  status: "active" | "closed";
  creatorId: string;
  creatorName: string;
  options: GroupPollOption[];
  createdAt: string;
  updatedAt: string;
};

type GroupActivityOwnerBucket = {
  version: 1;
  ownerUserId: string;
  chains: Record<string, GroupChainRecord>;
  polls: Record<string, GroupPollRecord>;
  updatedAt: string;
};

export type ParsedGroupChainOp = {
  targetId: string;
  content: string;
};

export type ParsedGroupPollOp = {
  targetId: string;
  rawChoices: string;
};

// ── 协议解析与全链路剥离 ────────────────────────────────────────────────────

const GROUP_CHAIN_PROTOCOL_RE = /[\[【]\s*群接龙参与\s*[：:]\s*([^\]】\r\n]{1,320}?)\s*[\]】]/g;
const GROUP_POLL_PROTOCOL_RE = /[\[【]\s*群投票参与\s*[：:]\s*([^\]】\r\n]{1,160}?)\s*[\]】]/g;
const GROUP_ACTIVITY_INCOMPLETE_RE = /[\[【]\s*(?:群接龙参与|群投票参与)\s*[：:][^\]】\r\n]*$/g;

function cleanSingleLine(value: unknown, maxLen: number): string {
  return String(value ?? "")
    .replace(/\u0000/g, "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function cleanMultiLine(value: unknown, maxLen: number): string {
  return String(value ?? "")
    .replace(/\u0000/g, "")
    .replace(/\r\n?/g, "\n")
    .trim()
    .slice(0, maxLen);
}

function normalizeOwnerUserId(ownerUserId?: string | null): string {
  const raw = String(ownerUserId ?? "").trim();
  if (!raw) return "default";
  return raw.replace(/^user:/i, "").replace(/[^a-zA-Z0-9._:-]/g, "_") || "default";
}

function makeShortId(prefix: "jl" | "tp" | "ent"): string {
  const rand = typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID().replace(/-/g, "").slice(0, 6)
    : `${Date.now().toString(36).slice(-3)}${Math.random().toString(36).slice(2, 5)}`;
  return `${prefix}_${rand}`;
}

function storageKeyForOwner(ownerUserId?: string | null): string {
  return `${GROUP_ACTIVITY_KV_PREFIX}${normalizeOwnerUserId(ownerUserId)}`;
}

function loadOwnerBucket(ownerUserId?: string | null): GroupActivityOwnerBucket {
  const safeOwner = normalizeOwnerUserId(ownerUserId);
  const empty: GroupActivityOwnerBucket = {
    version: 1,
    ownerUserId: safeOwner,
    chains: {},
    polls: {},
    updatedAt: "",
  };
  if (typeof window === "undefined") return empty;
  try {
    const raw = kvGet(storageKeyForOwner(safeOwner));
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<GroupActivityOwnerBucket>;
    return {
      version: 1,
      ownerUserId: safeOwner,
      chains: parsed.chains && typeof parsed.chains === "object" ? parsed.chains : {},
      polls: parsed.polls && typeof parsed.polls === "object" ? parsed.polls : {},
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
    };
  } catch {
    return empty;
  }
}

function saveOwnerBucket(
  ownerUserId: string | null | undefined,
  bucket: GroupActivityOwnerBucket,
  notifyDetail?: {
    scopeKind: GroupActivityScopeKind;
    scopeId: string;
    activityKind: "chain" | "poll";
    activityId: string;
  },
): void {
  const safeOwner = normalizeOwnerUserId(ownerUserId);
  if (typeof window === "undefined") return;
  const payload: GroupActivityOwnerBucket = {
    ...bucket,
    version: 1,
    ownerUserId: safeOwner,
    updatedAt: new Date().toISOString(),
  };
  kvSet(storageKeyForOwner(safeOwner), JSON.stringify(payload));
  window.dispatchEvent(
    new CustomEvent(GROUP_ACTIVITY_UPDATED_EVENT, {
      detail: {
        ownerUserId: safeOwner,
        ...(notifyDetail || {}),
      },
    }),
  );
}

/**
 * 幂等剥离所有群接龙/群投票隐藏协议标签（含未闭合流式截断残留）。
 * 用于流式预览、消息解析、气泡展示与历史清洗全链路，确保绝不漏字。
 */
export function stripGroupActivityProtocols(text: string): string {
  if (!text) return "";
  if (!text.includes("群接龙参与") && !text.includes("群投票参与")) return text;
  return text
    .replace(GROUP_CHAIN_PROTOCOL_RE, "")
    .replace(GROUP_POLL_PROTOCOL_RE, "")
    .replace(GROUP_ACTIVITY_INCOMPLETE_RE, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * 解析文本中嵌入的隐藏协议标记：
 * - [群接龙参与:接龙ID|你的接龙内容]
 * - [群投票参与:投票ID|选项编号（多选用逗号分隔，如1或1,3）]
 */
export function parseGroupActivityProtocols(rawText: string): {
  chainOps: ParsedGroupChainOp[];
  pollOps: ParsedGroupPollOp[];
  cleanText: string;
} {
  const chainOps: ParsedGroupChainOp[] = [];
  const pollOps: ParsedGroupPollOp[] = [];
  if (!rawText || (!rawText.includes("群接龙参与") && !rawText.includes("群投票参与"))) {
    return { chainOps, pollOps, cleanText: rawText || "" };
  }

  for (const match of rawText.matchAll(GROUP_CHAIN_PROTOCOL_RE)) {
    const body = (match[1] || "").trim();
    if (!body) continue;
    const sepIdx = body.search(/[|｜]/);
    if (sepIdx >= 0) {
      const targetId = cleanSingleLine(body.slice(0, sepIdx), 64);
      const content = cleanSingleLine(body.slice(sepIdx + 1), 160);
      if (content) {
        chainOps.push({ targetId, content });
      }
    } else {
      // 容错：AI 未写 ID 直接写了接龙内容（单活跃接龙时可自动归位）
      const content = cleanSingleLine(body, 160);
      if (content) {
        chainOps.push({ targetId: "", content });
      }
    }
  }

  for (const match of rawText.matchAll(GROUP_POLL_PROTOCOL_RE)) {
    const body = (match[1] || "").trim();
    if (!body) continue;
    const sepIdx = body.search(/[|｜]/);
    if (sepIdx >= 0) {
      const targetId = cleanSingleLine(body.slice(0, sepIdx), 64);
      const rawChoices = cleanSingleLine(body.slice(sepIdx + 1), 80);
      if (rawChoices) {
        pollOps.push({ targetId, rawChoices });
      }
    } else {
      const rawChoices = cleanSingleLine(body, 80);
      if (rawChoices) {
        pollOps.push({ targetId: "", rawChoices });
      }
    }
  }

  return {
    chainOps,
    pollOps,
    cleanText: stripGroupActivityProtocols(rawText),
  };
}

// ── 状态判定与查询 ──────────────────────────────────────────────────────────

export function isGroupPollEnded(poll: Pick<GroupPollRecord, "status" | "deadlineAt">): boolean {
  if (poll.status === "closed") return true;
  if (!poll.deadlineAt) return false;
  const ts = new Date(poll.deadlineAt).getTime();
  return Number.isFinite(ts) && Date.now() >= ts;
}

export function getGroupChainById(
  ownerUserId: string | null | undefined,
  chainId: string,
): GroupChainRecord | null {
  if (!chainId) return null;
  const bucket = loadOwnerBucket(ownerUserId);
  return bucket.chains[chainId] ?? null;
}

export function getGroupPollById(
  ownerUserId: string | null | undefined,
  pollId: string,
): GroupPollRecord | null {
  if (!pollId) return null;
  const bucket = loadOwnerBucket(ownerUserId);
  return bucket.polls[pollId] ?? null;
}

export function listScopeGroupActivities(
  ownerUserId: string | null | undefined,
  scopeKind: GroupActivityScopeKind,
  scopeId: string,
  options?: { activeOnly?: boolean },
): { chains: GroupChainRecord[]; polls: GroupPollRecord[] } {
  const bucket = loadOwnerBucket(ownerUserId);
  const chains = Object.values(bucket.chains)
    .filter(item => item.scopeKind === scopeKind && item.scopeId === scopeId)
    .filter(item => (options?.activeOnly ? item.status === "active" : true))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const polls = Object.values(bucket.polls)
    .filter(item => item.scopeKind === scopeKind && item.scopeId === scopeId)
    .filter(item => (options?.activeOnly ? !isGroupPollEnded(item) : true))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return { chains, polls };
}

// ── 群接龙 CRUD ─────────────────────────────────────────────────────────────

export function createGroupChain(input: {
  ownerUserId?: string | null;
  scopeKind: GroupActivityScopeKind;
  scopeId: string;
  title: string;
  description?: string;
  exampleItem?: string;
  includeCreatorFirstEntry?: boolean;
  creatorId: string;
  creatorName: string;
  creatorAvatar?: string;
  creatorKind?: GroupActivityActorKind;
}): GroupChainRecord {
  const safeOwner = normalizeOwnerUserId(input.ownerUserId);
  const bucket = loadOwnerBucket(safeOwner);
  const now = new Date().toISOString();
  const id = makeShortId("jl");
  const title = cleanSingleLine(input.title, 60) || "群接龙";
  const description = cleanMultiLine(input.description, 200) || undefined;
  const exampleItem = cleanSingleLine(input.exampleItem, 120) || undefined;
  const entries: GroupChainEntry[] = [];

  if (exampleItem && input.includeCreatorFirstEntry !== false) {
    entries.push({
      id: makeShortId("ent"),
      actorId: input.creatorId,
      actorName: cleanSingleLine(input.creatorName, 40) || "我",
      actorAvatar: input.creatorAvatar || undefined,
      actorKind: input.creatorKind || "user",
      content: exampleItem,
      createdAt: now,
      updatedAt: now,
    });
  }

  const record: GroupChainRecord = {
    id,
    scopeKind: input.scopeKind,
    scopeId: input.scopeId,
    ownerUserId: safeOwner,
    title,
    description,
    exampleItem,
    creatorId: input.creatorId,
    creatorName: cleanSingleLine(input.creatorName, 40) || "我",
    status: "active",
    entries,
    createdAt: now,
    updatedAt: now,
  };

  bucket.chains[id] = record;
  saveOwnerBucket(safeOwner, bucket, {
    scopeKind: input.scopeKind,
    scopeId: input.scopeId,
    activityKind: "chain",
    activityId: id,
  });
  return record;
}

export function upsertGroupChainEntry(input: {
  ownerUserId?: string | null;
  chainId: string;
  actorId: string;
  actorName: string;
  actorAvatar?: string;
  actorKind: GroupActivityActorKind;
  content: string;
  /** AI 参与时若该角色已有完全相同内容，直接去重忽略 */
  dedupeSameContent?: boolean;
}): { ok: boolean; changed: boolean; updatedExisting: boolean; chain?: GroupChainRecord; error?: string } {
  const safeOwner = normalizeOwnerUserId(input.ownerUserId);
  const bucket = loadOwnerBucket(safeOwner);
  const chain = bucket.chains[input.chainId];
  if (!chain) return { ok: false, changed: false, updatedExisting: false, error: "该接龙不存在" };
  if (chain.status === "closed") {
    return { ok: false, changed: false, updatedExisting: false, error: "该接龙已结束" };
  }
  const content = cleanSingleLine(input.content, 160);
  if (!content) {
    return { ok: false, changed: false, updatedExisting: false, error: "请填写接龙内容" };
  }

  const now = new Date().toISOString();
  const existingIdx = chain.entries.findIndex(item => item.actorId === input.actorId);
  let nextEntries: GroupChainEntry[];
  let updatedExisting = false;

  if (existingIdx >= 0) {
    const existing = chain.entries[existingIdx];
    if (input.dedupeSameContent && existing.content === content) {
      return { ok: true, changed: false, updatedExisting: true, chain };
    }
    updatedExisting = true;
    nextEntries = chain.entries.map((item, idx) =>
      idx === existingIdx
        ? {
            ...item,
            actorName: cleanSingleLine(input.actorName, 40) || item.actorName,
            actorAvatar: input.actorAvatar ?? item.actorAvatar,
            content,
            updatedAt: now,
          }
        : item,
    );
  } else {
    nextEntries = [
      ...chain.entries,
      {
        id: makeShortId("ent"),
        actorId: input.actorId,
        actorName: cleanSingleLine(input.actorName, 40) || "群成员",
        actorAvatar: input.actorAvatar || undefined,
        actorKind: input.actorKind,
        content,
        createdAt: now,
        updatedAt: now,
      },
    ];
  }

  const updated: GroupChainRecord = {
    ...chain,
    entries: nextEntries,
    updatedAt: now,
  };
  bucket.chains[chain.id] = updated;
  saveOwnerBucket(safeOwner, bucket, {
    scopeKind: updated.scopeKind,
    scopeId: updated.scopeId,
    activityKind: "chain",
    activityId: updated.id,
  });
  return { ok: true, changed: true, updatedExisting, chain: updated };
}

export function closeGroupChain(
  ownerUserId: string | null | undefined,
  chainId: string,
): GroupChainRecord | null {
  const safeOwner = normalizeOwnerUserId(ownerUserId);
  const bucket = loadOwnerBucket(safeOwner);
  const chain = bucket.chains[chainId];
  if (!chain) return null;
  const updated: GroupChainRecord = {
    ...chain,
    status: "closed",
    updatedAt: new Date().toISOString(),
  };
  bucket.chains[chainId] = updated;
  saveOwnerBucket(safeOwner, bucket, {
    scopeKind: updated.scopeKind,
    scopeId: updated.scopeId,
    activityKind: "chain",
    activityId: updated.id,
  });
  return updated;
}

// ── 群投票 CRUD ─────────────────────────────────────────────────────────────

export function createGroupPoll(input: {
  ownerUserId?: string | null;
  scopeKind: GroupActivityScopeKind;
  scopeId: string;
  title: string;
  options: string[];
  multiSelect: boolean;
  anonymous: boolean;
  deadlineAt?: string;
  creatorId: string;
  creatorName: string;
}): GroupPollRecord {
  const safeOwner = normalizeOwnerUserId(input.ownerUserId);
  const bucket = loadOwnerBucket(safeOwner);
  const now = new Date().toISOString();
  const id = makeShortId("tp");
  const title = cleanSingleLine(input.title, 80) || "群投票";
  const cleanedLabels = input.options
    .map(opt => cleanSingleLine(opt, 60))
    .filter(Boolean)
    .slice(0, 6);
  const finalLabels = cleanedLabels.length >= 2 ? cleanedLabels : ["赞成", "反对"];

  const record: GroupPollRecord = {
    id,
    scopeKind: input.scopeKind,
    scopeId: input.scopeId,
    ownerUserId: safeOwner,
    title,
    multiSelect: Boolean(input.multiSelect),
    anonymous: Boolean(input.anonymous),
    deadlineAt: input.deadlineAt || undefined,
    status: "active",
    creatorId: input.creatorId,
    creatorName: cleanSingleLine(input.creatorName, 40) || "我",
    options: finalLabels.map((label, idx) => ({
      id: String(idx + 1),
      index: idx + 1,
      label,
      voters: [],
    })),
    createdAt: now,
    updatedAt: now,
  };

  bucket.polls[id] = record;
  saveOwnerBucket(safeOwner, bucket, {
    scopeKind: input.scopeKind,
    scopeId: input.scopeId,
    activityKind: "poll",
    activityId: id,
  });
  return record;
}

export function castGroupPollVote(input: {
  ownerUserId?: string | null;
  pollId: string;
  actorId: string;
  actorName: string;
  actorAvatar?: string;
  actorKind: GroupActivityActorKind;
  /** 1-based 选项编号列表 */
  optionIndices: number[];
  /** AI 端防同一角色重复刷票：若已投过任意项则跳过 */
  preventRepeatIfAlreadyVoted?: boolean;
}): { ok: boolean; changed: boolean; poll?: GroupPollRecord; error?: string } {
  const safeOwner = normalizeOwnerUserId(input.ownerUserId);
  const bucket = loadOwnerBucket(safeOwner);
  const poll = bucket.polls[input.pollId];
  if (!poll) return { ok: false, changed: false, error: "该投票不存在" };
  if (isGroupPollEnded(poll)) {
    return { ok: false, changed: false, error: "该投票已截止" };
  }

  const validIndices = Array.from(
    new Set(
      input.optionIndices
        .map(n => Math.floor(Number(n)))
        .filter(n => Number.isFinite(n) && n >= 1 && n <= poll.options.length),
    ),
  );
  if (validIndices.length === 0) {
    return { ok: false, changed: false, error: "请选择至少一个有效选项" };
  }

  const alreadyVoted = poll.options.some(opt => opt.voters.some(v => v.actorId === input.actorId));
  if (alreadyVoted && input.preventRepeatIfAlreadyVoted) {
    return { ok: true, changed: false, poll };
  }

  const chosenSet = new Set(poll.multiSelect ? validIndices : [validIndices[0]]);
  const prevChosen = new Set(
    poll.options
      .filter(opt => opt.voters.some(v => v.actorId === input.actorId))
      .map(opt => opt.index),
  );
  if (
    prevChosen.size === chosenSet.size
    && [...chosenSet].every(idx => prevChosen.has(idx))
  ) {
    return { ok: true, changed: false, poll };
  }

  const now = new Date().toISOString();
  const voterRecord: GroupPollVoter = {
    actorId: input.actorId,
    actorName: cleanSingleLine(input.actorName, 40) || "群成员",
    actorAvatar: input.actorAvatar || undefined,
    actorKind: input.actorKind,
    votedAt: now,
  };

  const nextOptions = poll.options.map((opt) => {
    const withoutActor = opt.voters.filter(v => v.actorId !== input.actorId);
    if (chosenSet.has(opt.index)) {
      return {
        ...opt,
        voters: [...withoutActor, voterRecord],
      };
    }
    return {
      ...opt,
      voters: withoutActor,
    };
  });

  const updated: GroupPollRecord = {
    ...poll,
    options: nextOptions,
    updatedAt: now,
  };
  bucket.polls[poll.id] = updated;
  saveOwnerBucket(safeOwner, bucket, {
    scopeKind: updated.scopeKind,
    scopeId: updated.scopeId,
    activityKind: "poll",
    activityId: updated.id,
  });
  return { ok: true, changed: true, poll: updated };
}

export function closeGroupPoll(
  ownerUserId: string | null | undefined,
  pollId: string,
): GroupPollRecord | null {
  const safeOwner = normalizeOwnerUserId(ownerUserId);
  const bucket = loadOwnerBucket(safeOwner);
  const poll = bucket.polls[pollId];
  if (!poll) return null;
  const updated: GroupPollRecord = {
    ...poll,
    status: "closed",
    updatedAt: new Date().toISOString(),
  };
  bucket.polls[pollId] = updated;
  saveOwnerBucket(safeOwner, bucket, {
    scopeKind: updated.scopeKind,
    scopeId: updated.scopeId,
    activityKind: "poll",
    activityId: updated.id,
  });
  return updated;
}

// ── AI 参与落盘与智能容错匹配 ───────────────────────────────────────────────

function matchTargetActivity<T extends { id: string; title: string }>(
  items: T[],
  rawTargetId: string,
): T | null {
  if (items.length === 0) return null;
  const cleaned = rawTargetId.trim();
  if (cleaned) {
    const exact = items.find(i => i.id.toLowerCase() === cleaned.toLowerCase());
    if (exact) return exact;
    const partialId = items.find(
      i => i.id.toLowerCase().includes(cleaned.toLowerCase()) || cleaned.toLowerCase().includes(i.id.toLowerCase()),
    );
    if (partialId) return partialId;
    const byTitle = items.find(
      i => i.title.toLowerCase().includes(cleaned.toLowerCase()) || cleaned.toLowerCase().includes(i.title.toLowerCase()),
    );
    if (byTitle) return byTitle;
  }
  return items.length === 1 ? items[0] : items[0];
}

function parsePollChoicesForRecord(rawChoices: string, poll: GroupPollRecord): number[] {
  const text = rawChoices.trim();
  if (!text) return [];
  const indices: number[] = [];

  // 1) 提取明确数字（支持 1 / 1,3 / 1、3 / 选项1 和 选项2）
  const digitMatches = text.match(/\d+/g);
  if (digitMatches && digitMatches.length > 0) {
    for (const m of digitMatches) {
      const n = parseInt(m, 10);
      if (Number.isFinite(n) && n >= 1 && n <= poll.options.length) {
        indices.push(n);
      }
    }
  }

  // 2) 若未解析到有效数字，按选项文字匹配兜底
  if (indices.length === 0) {
    const lower = text.toLowerCase();
    for (const opt of poll.options) {
      const optLower = opt.label.toLowerCase();
      if (optLower && (lower.includes(optLower) || optLower.includes(lower))) {
        indices.push(opt.index);
      }
    }
  }

  const deduped = Array.from(new Set(indices));
  return poll.multiSelect ? deduped : deduped.slice(0, 1);
}

export function applyGroupActivityOpsFromAI(params: {
  ownerUserId?: string | null;
  scopeKind: GroupActivityScopeKind;
  scopeId: string;
  actorId: string;
  actorName: string;
  actorAvatar?: string;
  actorKind: Exclude<GroupActivityActorKind, "user">;
  chainOps: ParsedGroupChainOp[];
  pollOps: ParsedGroupPollOp[];
}): {
  updatedChains: GroupChainRecord[];
  updatedPolls: GroupPollRecord[];
} {
  const updatedChains: GroupChainRecord[] = [];
  const updatedPolls: GroupPollRecord[] = [];
  if (params.chainOps.length === 0 && params.pollOps.length === 0) {
    return { updatedChains, updatedPolls };
  }

  const { chains: activeChains, polls: activePolls } = listScopeGroupActivities(
    params.ownerUserId,
    params.scopeKind,
    params.scopeId,
    { activeOnly: true },
  );

  for (const op of params.chainOps) {
    const target = matchTargetActivity(activeChains, op.targetId);
    if (!target) continue;
    const res = upsertGroupChainEntry({
      ownerUserId: params.ownerUserId,
      chainId: target.id,
      actorId: params.actorId,
      actorName: params.actorName,
      actorAvatar: params.actorAvatar,
      actorKind: params.actorKind,
      content: op.content,
      dedupeSameContent: true,
    });
    if (res.ok && res.changed && res.chain) {
      updatedChains.push(res.chain);
    }
  }

  for (const op of params.pollOps) {
    const target = matchTargetActivity(activePolls, op.targetId);
    if (!target) continue;
    const indices = parsePollChoicesForRecord(op.rawChoices, target);
    if (indices.length === 0) continue;
    const res = castGroupPollVote({
      ownerUserId: params.ownerUserId,
      pollId: target.id,
      actorId: params.actorId,
      actorName: params.actorName,
      actorAvatar: params.actorAvatar,
      actorKind: params.actorKind,
      optionIndices: indices,
      preventRepeatIfAlreadyVoted: true,
    });
    if (res.ok && res.changed && res.poll) {
      updatedPolls.push(res.poll);
    }
  }

  return { updatedChains, updatedPolls };
}

// ── 预设开关检查与实时上下文构造 ────────────────────────────────────────────

/**
 * 解析当前生效预设对「群接龙/群投票协议」的策略：
 * - 若预设中存在 identifier = group_chat_chain_and_poll：
 *   - 若被用户手动关闭（enabled=false），返回 { enabled: false, ruleText: "" }，尊重用户关闭；
 *   - 若开启，返回该条目实际内容（保留用户自定义编辑），避免预设 tags 同时包含双端 tag 时 `every` 不命中。
 * - 若当前为不含该条目的自定义预设（或无预设）：返回 { enabled: true, ruleText: DEFAULT_GROUP_ACTIVITY_PROTOCOL_TEXT } 兜底注入。
 */
export function resolveGroupActivityProtocolInstruction(
  preset: PresetConfig | null | undefined,
): { enabled: boolean; ruleText: string; fromPreset: boolean } {
  if (!preset || !Array.isArray(preset.prompts)) {
    return {
      enabled: true,
      ruleText: DEFAULT_GROUP_ACTIVITY_PROTOCOL_TEXT,
      fromPreset: false,
    };
  }
  const entry = preset.prompts.find(p => p.identifier === GROUP_ACTIVITY_PRESET_IDENTIFIER);
  if (!entry) {
    return {
      enabled: true,
      ruleText: DEFAULT_GROUP_ACTIVITY_PROTOCOL_TEXT,
      fromPreset: false,
    };
  }
  const orderEntry = preset.prompt_order?.find(o => o.identifier === GROUP_ACTIVITY_PRESET_IDENTIFIER);
  const isEnabled = orderEntry ? orderEntry.enabled : entry.enabled;
  if (!isEnabled) {
    return { enabled: false, ruleText: "", fromPreset: true };
  }
  const content = (entry.content || "").trim() || DEFAULT_GROUP_ACTIVITY_PROTOCOL_TEXT;
  return { enabled: true, ruleText: content, fromPreset: true };
}

/**
 * 构造当前群聊 / 小红书粉丝群中活跃接龙与活跃投票的实时上下文块，供 AI 读懂进度并自然参与。
 */
export function buildGroupActivityPromptContext(
  ownerUserId: string | null | undefined,
  scopeKind: GroupActivityScopeKind,
  scopeId: string,
): {
  hasActive: boolean;
  contextText: string;
  activeChainCount: number;
  activePollCount: number;
} {
  const { chains, polls } = listScopeGroupActivities(ownerUserId, scopeKind, scopeId, { activeOnly: true });
  const activeChains = chains.slice(0, 4);
  const activePolls = polls.slice(0, 4);

  if (activeChains.length === 0 && activePolls.length === 0) {
    return { hasActive: false, contextText: "", activeChainCount: 0, activePollCount: 0 };
  }

  const lines: string[] = [
    "<active_group_activities>",
    "当前群内正在进行以下实时互动（你可根据人设自主选择参与、吐槽或围观，切勿强行全员机械参加）：",
  ];

  if (activeChains.length > 0) {
    lines.push("");
    lines.push("【进行中的群接龙】");
    for (const chain of activeChains) {
      lines.push(`- 接龙ID：${chain.id}｜主题：${chain.title}（发起人：${chain.creatorName}）`);
      if (chain.description) lines.push(`  说明：${chain.description}`);
      if (chain.exampleItem) lines.push(`  示例格式：${chain.exampleItem}`);
      if (chain.entries.length > 0) {
        lines.push(`  当前已有 ${chain.entries.length} 人接龙（下一编号为 ${chain.entries.length + 1}.）：`);
        chain.entries.slice(-12).forEach((entry, idx) => {
          const realNum = chain.entries.length > 12 ? chain.entries.length - 12 + idx + 1 : idx + 1;
          lines.push(`    ${realNum}. ${entry.actorName}：${entry.content}`);
        });
      } else {
        lines.push("  当前还没有人接龙（第 1 条空缺）。");
      }
      lines.push(`  参与协议：[群接龙参与:${chain.id}|你的接龙内容]`);
    }
  }

  if (activePolls.length > 0) {
    lines.push("");
    lines.push("【进行中的群投票】");
    for (const poll of activePolls) {
      const totalVotes = poll.options.reduce((sum, opt) => sum + opt.voters.length, 0);
      const modeText = `${poll.multiSelect ? "多选" : "单选"} · ${poll.anonymous ? "匿名投票" : "公开票选人"}`;
      lines.push(`- 投票ID：${poll.id}｜标题：${poll.title}（${modeText}，发起人：${poll.creatorName}，累计 ${totalVotes} 票）`);
      for (const opt of poll.options) {
        const voterHint =
          !poll.anonymous && opt.voters.length > 0
            ? `（已投：${opt.voters.map(v => v.actorName).slice(0, 6).join("、")}${opt.voters.length > 6 ? "等" : ""}）`
            : "";
        lines.push(`    ${opt.index}. ${opt.label} —— ${opt.voters.length} 票${voterHint}`);
      }
      lines.push(`  参与协议：[群投票参与:${poll.id}|选项编号${poll.multiSelect ? "（多选用逗号分隔，如 1,3）" : "（单选填单个数字，如 1）"}]`);
    }
  }

  lines.push("</active_group_activities>");
  return {
    hasActive: true,
    contextText: lines.join("\n"),
    activeChainCount: activeChains.length,
    activePollCount: activePolls.length,
  };
}

/** 格式化为聊天历史中简洁自然的可读摘要 */
export function formatGroupChainForHistory(chain: GroupChainRecord): string {
  const preview = chain.entries
    .slice(0, 5)
    .map((e, i) => `${i + 1}.${e.actorName}:${e.content}`)
    .join("；");
  return `[群接龙(${chain.id}):${chain.title}${chain.entries.length > 0 ? `｜当前${chain.entries.length}人：${preview}` : ""}]`;
}

export function formatGroupPollForHistory(poll: GroupPollRecord): string {
  const opts = poll.options.map(o => `${o.index}.${o.label}(${o.voters.length}票)`).join(" / ");
  return `[群投票(${poll.id}):${poll.title}｜${poll.multiSelect ? "多选" : "单选"}｜${poll.anonymous ? "匿名" : "公开"}｜${opts}]`;
}
