// lib/character-relation-autofill.ts
// 「一键补齐关联」核心模块：
// 1. 收集参与范围（仅当前城市 / 全部城市）的角色卡、关联世界书、长期/核心记忆与已有连线；
// 2. 严格遵循多用户隔离与隐私策略：只读取角色默认绑定用户的记忆，不混入其他用户私密细节；
// 3. 本地精简裁剪控制总字数，单次 simpleLLMCall 完成全量关系推理（不走聊天预设与正则）；
// 4. 解析 JSON 并做本地防重校验，返回附带依据与同城/跨城标记的候选关系列表供用户预览确认。

import { simpleLLMCall } from "./api-helpers";
import { loadCharacters } from "./character-storage";
import type { Character } from "./character-types";
import {
  getCharacterWorldDisplayName,
  getCharacterWorldUserIdentityId,
  getCharacterWorldUserNodeId,
  loadCharacterWorldGroups,
  loadCrossWorldRelations,
  type CharacterWorldGroup,
  type CharacterWorldRelation,
} from "./character-world-storage";
import { resolveMemoryEntryOwnership } from "./data-access";
import { makeCharEntityId, makeUserEntityId } from "./entity-id";
import { loadMemoryEntries } from "./memory-storage";
import type { MemoryEntry } from "./memory-types";
import { resolvePrivacyPolicy } from "./privacy-settings";
import {
  loadApiConfigs,
  loadBindingConfig,
  loadWorldBooks,
  resolveBinding,
  resolveUserIdentity,
} from "./settings-storage";
import type { ApiConfig, WorldBookEntry } from "./settings-types";
import type { UserIdentity } from "@/components/settings/user-identity-editor-sheet";

export type RelationAutoFillScope = "current_city" | "all_cities";

export type RelationEvidenceSource = "人设" | "世界书" | "记忆" | "综合";

export type AutoFillRelationCandidate = {
  id: string;
  fromNodeId: string;
  toNodeId: string;
  fromName: string;
  toName: string;
  fromIsUser: boolean;
  toIsUser: boolean;
  fromWorldId: string | null;
  toWorldId: string | null;
  fromWorldName: string;
  toWorldName: string;
  isCrossWorld: boolean;
  /** 同城写入目标城市 ID（跨城时为 null） */
  targetWorldId: string | null;
  /** 同城写入目标城市展示名（跨城时为空字符串） */
  targetWorldName: string;
  label: string;
  source: RelationEvidenceSource;
  evidence: string;
};

export type AutoFillRelationOptions = {
  scope: RelationAutoFillScope;
  currentWorldId: string;
  includeUserRelations: boolean;
  signal?: AbortSignal;
};

export type AutoFillContextStats = {
  characterCount: number;
  userCount: number;
  existingRelationCount: number;
  worldBookEntryCount: number;
  memoryEntryCount: number;
  promptChars: number;
};

export type AutoFillRelationResult = {
  candidates: AutoFillRelationCandidate[];
  /** 因已有连线或格式越界而被本地拦截过滤的条数 */
  filteredDuplicateCount: number;
  /** 未调用 AI 即跳过的原因（如角色不足或全部节点对已有连线） */
  earlyStopReason?: string;
  stats: AutoFillContextStats;
};

// ── 本地裁剪预算（单次 AI 调用总输入控制在 ~10,000 字符以内） ──────────────────

const BUDGET_WORLD_DESC_PER_CITY = 200;
const BUDGET_WORLD_DESC_TOTAL = 800;
const BUDGET_PERSONA_TOTAL = 4500;
const BUDGET_PERSONA_MIN_PER_CHAR = 160;
const BUDGET_PERSONA_MAX_PER_CHAR = 600;
const BUDGET_WORLDBOOK_TOTAL = 2200;
const BUDGET_WORLDBOOK_PER_ENTRY = 220;
const BUDGET_MEMORY_TOTAL = 2000;
const BUDGET_MEMORY_PER_CHAR = 260;
const BUDGET_MEMORY_PER_ENTRY = 100;
const BUDGET_USER_IDENTITIES_TOTAL = 800;

const RELATION_HINT_KEYWORDS = [
  "父", "母", "爸", "妈", "哥", "姐", "弟", "妹", "兄", "叔", "姨", "舅", "姑", "祖", "亲", "家",
  "夫", "妻", "婚", "恋", "爱", "前任", "未婚", "青梅", "竹马", "暗恋", "暧昧", "伴侣", "对象",
  "友", "闺蜜", "发小", "同桌", "同学", "校友", "室友", "师", "徒", "学长", "学姐", "学弟", "学妹",
  "同事", "上司", "下属", "老板", "助理", "秘书", "搭档", "合伙", "雇主", "保镖", "医生", "客户",
  "邻居", "房东", "租客", "敌", "仇", "对手", "竞争", "盟友", "线人", "组织", "家族", "认识", "相识", "介绍",
];

function makePairKey(a: string, b: string): string {
  return a <= b ? `${a}::${b}` : `${b}::${a}`;
}

function normalizeCompactText(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

function truncateText(text: string, maxChars: number): string {
  const clean = normalizeCompactText(text);
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 1) return clean.slice(0, Math.max(0, maxChars));
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

function splitSentences(text: string): string[] {
  return text
    .split(/[\n。！？!?；;]+/)
    .map(s => s.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function countMentionedNames(text: string, names: ReadonlyArray<string>): number {
  if (!text) return 0;
  let hits = 0;
  for (const name of names) {
    if (name.length >= 1 && text.includes(name)) hits += 1;
  }
  return hits;
}

function hasRelationKeyword(text: string): boolean {
  return RELATION_HINT_KEYWORDS.some(kw => text.includes(kw));
}

/** 为单个角色裁剪人设：优先保留性格、NPC 关联线索、提及他人名字或关系关键词的句子，再补齐简介/前段。 */
function buildCompactCharacterPersona(
  char: Character,
  otherNames: ReadonlyArray<string>,
  nameById: Map<string, string>,
  budget: number,
): string {
  const pieces: string[] = [];
  let used = 0;

  const pushPiece = (label: string, content: string, maxLen?: number) => {
    const remaining = budget - used;
    if (remaining < 14) return;
    const cleaned = normalizeCompactText(content);
    if (!cleaned) return;
    const prefix = label ? `${label}：` : "";
    const allow = Math.min(remaining - prefix.length, maxLen ?? remaining);
    if (allow < 10) return;
    const text = truncateText(cleaned, allow);
    pieces.push(`${prefix}${text}`);
    used += prefix.length + text.length + 1;
  };

  // 1. 显式 NPC 关联配置（零成本强线索）
  if (char.npcConfig?.enabled && char.npcConfig.relatedCharacterId) {
    const relatedName = nameById.get(char.npcConfig.relatedCharacterId);
    if (relatedName) {
      const relNote = char.npcConfig.relationToChar?.trim()
        ? `与${relatedName}的关系设定为「${char.npcConfig.relationToChar.trim()}」`
        : `关联角色：${relatedName}`;
      pushPiece("NPC联动", relNote, 80);
    }
  }

  // 2. 性格概括（短小精悍）
  if (char.personality?.trim()) {
    pushPiece("性格", char.personality, Math.min(80, Math.floor(budget * 0.25)));
  }

  // 3. 人设中命中其他参与角色名或关系关键词的句子（最高信息密度）
  const personaRaw = char.persona?.trim() || "";
  if (personaRaw) {
    const sentences = splitSentences(personaRaw);
    const prioritized: Array<{ text: string; score: number; idx: number }> = [];
    sentences.forEach((s, idx) => {
      const nameHits = countMentionedNames(s, otherNames);
      const kwHit = hasRelationKeyword(s) ? 1 : 0;
      if (nameHits > 0 || kwHit > 0) {
        prioritized.push({ text: s, score: nameHits * 10 + kwHit * 2, idx });
      }
    });
    prioritized.sort((a, b) => b.score - a.score || a.idx - b.idx);

    const chosenClues: string[] = [];
    const clueBudget = Math.floor((budget - used) * 0.65);
    let clueUsed = 0;
    for (const item of prioritized) {
      if (clueUsed >= clueBudget) break;
      const snippet = truncateText(item.text, Math.min(110, clueBudget - clueUsed));
      if (snippet.length >= 6) {
        chosenClues.push(snippet);
        clueUsed += snippet.length + 1;
      }
    }
    if (chosenClues.length > 0) {
      pushPiece("关系线索", chosenClues.join("；"));
    }
  }

  // 4. 剩余额度补齐简量人设或人设前段
  if (budget - used >= 24) {
    const fallback = char.briefPersona?.trim() || personaRaw;
    if (fallback) {
      pushPiece("背景", fallback);
    }
  }

  return pieces.join(" | ") || "（暂无详细人设）";
}

/** 汇总并按相关性裁剪参与角色绑定的世界书条目。 */
function collectCompactWorldBookLines(
  characters: ReadonlyArray<Character>,
  allParticipantNames: ReadonlyArray<string>,
): { lines: string[]; entryCount: number } {
  const bindings = loadBindingConfig();
  const allBooks = loadWorldBooks();
  const bookById = new Map(allBooks.map(b => [b.id, b]));

  const bookIds = new Set<string>();
  for (const char of characters) {
    const slot = resolveBinding(bindings, char.id, "chat");
    for (const id of slot.worldBookIds ?? []) {
      bookIds.add(id);
    }
  }
  if (bookIds.size === 0) return { lines: [], entryCount: 0 };

  const seenEntryKey = new Set<string>();
  const scored: Array<{
    bookName: string;
    entry: WorldBookEntry;
    score: number;
    order: number;
  }> = [];

  for (const bookId of bookIds) {
    const book = bookById.get(bookId);
    if (!book) continue;
    for (const entry of book.entries ?? []) {
      if (entry.disable) continue;
      const content = normalizeCompactText(entry.content || "");
      if (!content) continue;
      const dedupKey = `${book.id}::${entry.uid || content.slice(0, 40)}`;
      if (seenEntryKey.has(dedupKey)) continue;
      seenEntryKey.add(dedupKey);

      const searchable = `${entry.comment || ""} ${entry.key || ""} ${content}`;
      const nameHits = countMentionedNames(searchable, allParticipantNames);
      const kwHit = hasRelationKeyword(searchable) ? 1 : 0;
      const constBoost = entry.constant ? 1 : 0;

      // 毫无命中且非常驻条目直接跳过，节省 token
      if (nameHits === 0 && kwHit === 0 && constBoost === 0) continue;

      const score = (nameHits >= 2 ? 40 : nameHits * 15) + kwHit * 5 + constBoost * 3;
      scored.push({
        bookName: book.name || "世界书",
        entry,
        score,
        order: entry.insertion_order ?? 50,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.order - b.order);

  const lines: string[] = [];
  let used = 0;
  for (const item of scored) {
    if (used >= BUDGET_WORLDBOOK_TOTAL) break;
    const title = (item.entry.comment || item.entry.key || "").trim();
    const header = title ? `[${item.bookName}/${truncateText(title, 24)}] ` : `[${item.bookName}] `;
    const remain = BUDGET_WORLDBOOK_TOTAL - used;
    if (remain < header.length + 20) break;
    const body = truncateText(item.entry.content, Math.min(BUDGET_WORLDBOOK_PER_ENTRY, remain - header.length));
    const line = `- ${header}${body}`;
    lines.push(line);
    used += line.length + 1;
  }

  return { lines, entryCount: lines.length };
}

/**
 * 严格防串户地读取各角色的核心/长期记忆：
 * - 仅读取归属该角色默认绑定用户（resolveUserIdentity(char.id)）的记忆；
 * - 绝不读取其他用户的私密记忆或聊天记录原文；
 * - 未勾选用户关联时，仅采纳提及了其他参与角色名的记忆条目。
 */
async function collectIsolatedCompactMemories(
  characters: ReadonlyArray<Character>,
  boundUserByCharId: Map<string, UserIdentity | null>,
  allOtherCharNamesByCharId: Map<string, string[]>,
  includeUserRelations: boolean,
): Promise<{ byCharId: Map<string, string[]>; totalEntryCount: number }> {
  const byCharId = new Map<string, string[]>();
  let totalUsed = 0;
  let totalEntryCount = 0;

  const perCharBudget = Math.min(
    BUDGET_MEMORY_PER_CHAR,
    Math.max(100, Math.floor(BUDGET_MEMORY_TOTAL / Math.max(1, characters.length))),
  );

  for (const char of characters) {
    if (totalUsed >= BUDGET_MEMORY_TOTAL) break;
    const boundUser = boundUserByCharId.get(char.id);
    if (!boundUser) continue;
    const boundUserEntityId = makeUserEntityId(boundUser.id);

    let entries: MemoryEntry[] = [];
    try {
      entries = await loadMemoryEntries(char.id);
    } catch {
      continue;
    }
    if (entries.length === 0) continue;

    // 严格隔离：只允许归属于该角色默认绑定用户的记忆
    const ownEntries = entries.filter(entry => {
      const ownership = resolveMemoryEntryOwnership(entry);
      return ownership.ownerUserId === boundUserEntityId;
    });
    if (ownEntries.length === 0) continue;

    const otherCharNames = allOtherCharNamesByCharId.get(char.id) ?? [];
    const scored = ownEntries
      .map(entry => {
        const content = normalizeCompactText(entry.content || "");
        if (!content) return null;
        const nameHits = countMentionedNames(content, otherCharNames);
        // 若不补齐用户关联，仅保留提及了其他参与角色的记忆，避免混入纯私人对话记忆
        if (!includeUserRelations && nameHits === 0) return null;
        const typeScore = entry.type === "core" ? 20 : 0;
        const kwScore = hasRelationKeyword(content) ? 6 : 0;
        const ts = Date.parse(entry.updatedAt || entry.createdAt) || 0;
        return {
          entry,
          content,
          score: nameHits * 30 + typeScore + kwScore + Math.round((entry.importance || 0) * 5),
          ts,
        };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));

    if (scored.length === 0) continue;
    scored.sort((a, b) => b.score - a.score || b.ts - a.ts);

    const picked: string[] = [];
    let charUsed = 0;
    for (const item of scored) {
      if (charUsed >= perCharBudget || totalUsed >= BUDGET_MEMORY_TOTAL) break;
      const tag = item.entry.type === "core" ? "核心" : "长期";
      const remain = Math.min(perCharBudget - charUsed, BUDGET_MEMORY_TOTAL - totalUsed);
      if (remain < 18) break;
      const snippet = truncateText(item.content, Math.min(BUDGET_MEMORY_PER_ENTRY, remain - 6));
      const line = `[${tag}]${snippet}`;
      picked.push(line);
      charUsed += line.length + 1;
      totalUsed += line.length + 1;
      totalEntryCount += 1;
    }

    if (picked.length > 0) {
      byCharId.set(char.id, picked);
    }
  }

  return { byCharId, totalEntryCount };
}

/** 解析用于一键补齐关联的 API 配置：优先参与角色的聊天绑定，回退全局默认 API。 */
function resolveAutoFillApiConfig(characters: ReadonlyArray<Character>): ApiConfig {
  const bindings = loadBindingConfig();
  const apiConfigs = loadApiConfigs();
  if (apiConfigs.length === 0) {
    throw new Error("尚未配置任何 LLM API，请先前往「设置 → API 设置」添加。");
  }

  for (const char of characters) {
    const slot = resolveBinding(bindings, char.id, "chat");
    if (slot.apiConfigId) {
      const found = apiConfigs.find(c => c.id === slot.apiConfigId);
      if (found) return found;
    }
  }

  if (bindings.globalDefaults.apiConfigId) {
    const found = apiConfigs.find(c => c.id === bindings.globalDefaults.apiConfigId);
    if (found) return found;
  }

  throw new Error("尚未绑定可用的 API 配置，请先在「设置 → 绑定设置」中配置默认 API。");
}

function normalizeEvidenceSource(raw: unknown): RelationEvidenceSource {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text.includes("世界书")) return "世界书";
  if (text.includes("记忆")) return "记忆";
  if (text.includes("人设") || text.includes("设定") || text.includes("角色卡")) return "人设";
  return "综合";
}

function cleanRelationLabel(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw
    .trim()
    .replace(/^[「『"“'【\[]+|[」』"”'】\]]+$/g, "")
    .replace(/[。！!？?；;，,]+$/g, "")
    .trim();
  return cleaned.slice(0, 16);
}

/** 容错提取 AI 返回的 JSON 数组（自动剥离思考块与 markdown 代码围栏）。 */
function parseRelationsJsonArray(rawText: string): unknown[] {
  const stripped = rawText
    .replace(/<(think|thought|reasoning)>[\s\S]*?<\/\1>/gi, "")
    .trim();

  const tryParseArray = (candidate: string): unknown[] | null => {
    try {
      const parsed = JSON.parse(candidate);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && typeof parsed === "object") {
        const obj = parsed as Record<string, unknown>;
        if (Array.isArray(obj.relations)) return obj.relations;
        if (Array.isArray(obj.items)) return obj.items;
        if (Array.isArray(obj.data)) return obj.data;
      }
      return null;
    } catch {
      return null;
    }
  };

  // 1. 直接解析
  const direct = tryParseArray(stripped);
  if (direct) return direct;

  // 2. 提取 ```json ... ``` 或 ``` ... ``` 代码块
  const fenceMatches = stripped.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi);
  for (const match of fenceMatches) {
    const parsed = tryParseArray(match[1].trim());
    if (parsed) return parsed;
  }

  // 3. 截取最外层 [ ... ] 或 { ... }
  const firstBracket = stripped.indexOf("[");
  const lastBracket = stripped.lastIndexOf("]");
  if (firstBracket >= 0 && lastBracket > firstBracket) {
    const parsed = tryParseArray(stripped.slice(firstBracket, lastBracket + 1));
    if (parsed) return parsed;
  }

  const firstBrace = stripped.indexOf("{");
  const lastBrace = stripped.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const parsed = tryParseArray(stripped.slice(firstBrace, lastBrace + 1));
    if (parsed) return parsed;
  }

  throw new Error("AI 返回格式异常，未能解析出有效的 JSON 关系列表，请重试。");
}

/**
 * 执行一次「一键补齐关联」推理（仅分析并返回预览候选，不修改任何存储）。
 */
export async function generateAutoFillRelations(
  options: AutoFillRelationOptions,
): Promise<AutoFillRelationResult> {
  const allCharacters = loadCharacters();
  const allGroups = loadCharacterWorldGroups();
  const allCrossRelations = loadCrossWorldRelations();

  const currentGroup = allGroups.find(g => g.id === options.currentWorldId) ?? allGroups[0];
  if (!currentGroup) {
    return {
      candidates: [],
      filteredDuplicateCount: 0,
      earlyStopReason: "未找到有效的城市卷宗。",
      stats: {
        characterCount: 0,
        userCount: 0,
        existingRelationCount: 0,
        worldBookEntryCount: 0,
        memoryEntryCount: 0,
        promptChars: 0,
      },
    };
  }

  const charById = new Map(allCharacters.map(c => [c.id, c]));
  const worldByCharId = new Map<string, CharacterWorldGroup>();
  for (const g of allGroups) {
    for (const mid of g.memberIds) worldByCharId.set(mid, g);
  }

  const targetGroups = options.scope === "current_city" ? [currentGroup] : allGroups;
  const targetChars: Character[] = [];
  const targetCharIdSet = new Set<string>();
  for (const g of targetGroups) {
    for (const mid of g.memberIds) {
      const char = charById.get(mid);
      if (char && !targetCharIdSet.has(char.id)) {
        targetCharIdSet.add(char.id);
        targetChars.push(char);
      }
    }
  }

  // 解析每个参与角色的默认绑定用户身份
  const boundUserByCharId = new Map<string, UserIdentity | null>();
  const targetUsersMap = new Map<string, UserIdentity>();
  for (const char of targetChars) {
    const bound = resolveUserIdentity(char.id);
    boundUserByCharId.set(char.id, bound);
    if (options.includeUserRelations && bound) {
      targetUsersMap.set(bound.id, bound);
    }
  }
  const targetUsers = [...targetUsersMap.values()];
  const targetUserNodeIdSet = new Set(targetUsers.map(u => getCharacterWorldUserNodeId(u.id)));
  const allParticipantNodeIdSet = new Set<string>([...targetCharIdSet, ...targetUserNodeIdSet]);

  if (targetChars.length === 0 || (targetChars.length < 2 && targetUsers.length === 0)) {
    return {
      candidates: [],
      filteredDuplicateCount: 0,
      earlyStopReason: options.includeUserRelations
        ? "当前范围内至少需要 1 个角色且有可配对对象（其他角色或绑定用户）才能补齐关联。"
        : "当前范围内角色不足 2 位，无法补齐角色间的关联（可勾选补齐用户关联或切换至全部城市）。",
      stats: {
        characterCount: targetChars.length,
        userCount: targetUsers.length,
        existingRelationCount: 0,
        worldBookEntryCount: 0,
        memoryEntryCount: 0,
        promptChars: 0,
      },
    };
  }

  // 收集全部已有连线（同城 + 跨城）用于严格去重
  const allExistingRelations: CharacterWorldRelation[] = [];
  const existingPairKeys = new Set<string>();
  for (const g of allGroups) {
    for (const rel of g.relations) {
      allExistingRelations.push(rel);
      existingPairKeys.add(makePairKey(rel.fromCharacterId, rel.toCharacterId));
    }
  }
  for (const rel of allCrossRelations) {
    allExistingRelations.push(rel);
    existingPairKeys.add(makePairKey(rel.fromCharacterId, rel.toCharacterId));
  }

  // 检查是否至少存在 1 对可补齐的缺口（避免所有关系已满时浪费 AI 调用）
  let possibleNewPairCount = 0;
  for (let i = 0; i < targetChars.length; i += 1) {
    for (let j = i + 1; j < targetChars.length; j += 1) {
      if (!existingPairKeys.has(makePairKey(targetChars[i].id, targetChars[j].id))) {
        possibleNewPairCount += 1;
      }
    }
    if (options.includeUserRelations) {
      const bound = boundUserByCharId.get(targetChars[i].id);
      if (bound) {
        const userNodeId = getCharacterWorldUserNodeId(bound.id);
        if (!existingPairKeys.has(makePairKey(targetChars[i].id, userNodeId))) {
          possibleNewPairCount += 1;
        }
      }
    }
  }

  if (possibleNewPairCount === 0) {
    return {
      candidates: [],
      filteredDuplicateCount: 0,
      earlyStopReason: "当前范围内的所有可配对节点均已建立连线，无需补齐。",
      stats: {
        characterCount: targetChars.length,
        userCount: targetUsers.length,
        existingRelationCount: existingPairKeys.size,
        worldBookEntryCount: 0,
        memoryEntryCount: 0,
        promptChars: 0,
      },
    };
  }

  // 校验 API 配置
  const apiConfig = resolveAutoFillApiConfig(targetChars);

  // 建立短代号映射（C1..Cn, U1..Um），省 token 且防模型拼错长 ID
  const codeToNodeId = new Map<string, string>();
  const nodeIdToCode = new Map<string, string>();
  const nameByNodeId = new Map<string, string>();

  targetChars.forEach((char, index) => {
    const code = `C${index + 1}`;
    codeToNodeId.set(code, char.id);
    nodeIdToCode.set(char.id, code);
    nameByNodeId.set(char.id, char.name?.trim() || "未命名角色");
  });
  targetUsers.forEach((user, index) => {
    const code = `U${index + 1}`;
    const nodeId = getCharacterWorldUserNodeId(user.id);
    codeToNodeId.set(code, nodeId);
    nodeIdToCode.set(nodeId, code);
    nameByNodeId.set(nodeId, user.name?.trim() || "用户");
  });

  // 全部角色名与参与名列表（用于相关性排序）
  const allCharNameById = new Map(allCharacters.map(c => [c.id, c.name?.trim() || "未命名角色"]));
  const allParticipantNames = [
    ...targetChars.map(c => c.name?.trim()).filter((n): n is string => Boolean(n)),
    ...targetUsers.map(u => u.name?.trim()).filter((n): n is string => Boolean(n)),
  ];
  const otherCharNamesByCharId = new Map<string, string[]>();
  for (const char of targetChars) {
    const others = targetChars
      .filter(c => c.id !== char.id)
      .map(c => c.name?.trim())
      .filter((n): n is string => Boolean(n));
    otherCharNamesByCharId.set(char.id, others);
  }

  // 1. 城市/世界观描述（裁剪）
  const cityDescLines: string[] = [];
  let cityDescUsed = 0;
  for (const g of targetGroups) {
    const desc = g.description?.trim();
    if (!desc || cityDescUsed >= BUDGET_WORLD_DESC_TOTAL) continue;
    const cityName = getCharacterWorldDisplayName(g);
    const remain = BUDGET_WORLD_DESC_TOTAL - cityDescUsed;
    if (remain < 24) break;
    const snippet = truncateText(desc, Math.min(BUDGET_WORLD_DESC_PER_CITY, remain - cityName.length - 4));
    const line = `- ${cityName}：${snippet}`;
    cityDescLines.push(line);
    cityDescUsed += line.length + 1;
  }

  // 2. 关联世界书（去重 + 相关性裁剪）
  const worldBookPack = collectCompactWorldBookLines(targetChars, allParticipantNames);

  // 3. 长期/核心记忆（严格防串户 + 裁剪）
  const memoryPack = await collectIsolatedCompactMemories(
    targetChars,
    boundUserByCharId,
    otherCharNamesByCharId,
    options.includeUserRelations,
  );

  // 4. 角色档案块（动态单角色预算）
  const personaBudgetPerChar = Math.max(
    BUDGET_PERSONA_MIN_PER_CHAR,
    Math.min(BUDGET_PERSONA_MAX_PER_CHAR, Math.floor(BUDGET_PERSONA_TOTAL / Math.max(1, targetChars.length))),
  );
  const characterLines: string[] = [];
  for (const char of targetChars) {
    const code = nodeIdToCode.get(char.id)!;
    const cityName = getCharacterWorldDisplayName(worldByCharId.get(char.id));
    const boundUser = boundUserByCharId.get(char.id);
    const boundCode = options.includeUserRelations && boundUser
      ? nodeIdToCode.get(getCharacterWorldUserNodeId(boundUser.id))
      : null;

    const otherNames = [
      ...(otherCharNamesByCharId.get(char.id) ?? []),
      ...(options.includeUserRelations && boundUser?.name?.trim() ? [boundUser.name.trim()] : []),
    ];
    const personaSummary = buildCompactCharacterPersona(char, otherNames, allCharNameById, personaBudgetPerChar);
    const memLines = memoryPack.byCharId.get(char.id) ?? [];

    const headerParts = [`[${code}] ${char.name?.trim() || "未命名角色"}`, `城市:${cityName}`];
    if (boundCode && boundUser) {
      headerParts.push(`默认绑定用户:${boundCode}(${boundUser.name?.trim() || "用户"})`);
    }
    const blockLines = [`${headerParts.join(" | ")}`, `  资料：${personaSummary}`];
    if (memLines.length > 0) {
      blockLines.push(`  记忆：${memLines.join("；")}`);
    }
    characterLines.push(blockLines.join("\n"));
  }

  // 5. 绑定用户身份块（仅勾选时注入）
  const userLines: string[] = [];
  if (options.includeUserRelations && targetUsers.length > 0) {
    let userUsed = 0;
    const perUserBudget = Math.max(100, Math.floor(BUDGET_USER_IDENTITIES_TOTAL / targetUsers.length));
    for (const user of targetUsers) {
      if (userUsed >= BUDGET_USER_IDENTITIES_TOTAL) break;
      const nodeId = getCharacterWorldUserNodeId(user.id);
      const code = nodeIdToCode.get(nodeId)!;
      const detailParts = [
        user.gender ? `性别:${user.gender}` : "",
        user.age ? `年龄:${user.age}` : "",
        user.occupation ? `职业:${user.occupation}` : "",
        user.bio?.trim() ? `简介:${truncateText(user.bio, 80)}` : "",
        user.customSettings?.trim() ? `设定:${truncateText(user.customSettings, 60)}` : "",
      ].filter(Boolean);
      const detail = truncateText(detailParts.join("；") || "无补充简介", perUserBudget);
      const line = `- [${code}] ${user.name?.trim() || "用户"}（用户身份）：${detail}`;
      userLines.push(line);
      userUsed += line.length + 1;
    }
  }

  // 6. 已有连线（受隐私设置约束，仅展示参与节点之间的已知关系）
  const existingLines: string[] = [];
  const shownExistingKeys = new Set<string>();
  for (const rel of allExistingRelations) {
    if (!allParticipantNodeIdSet.has(rel.fromCharacterId) || !allParticipantNodeIdSet.has(rel.toCharacterId)) {
      continue;
    }
    // 隐私检查：若涉及某用户节点，检查该用户对关联角色是否允许共享粗粒度关系事实
    const fromUid = getCharacterWorldUserIdentityId(rel.fromCharacterId);
    const toUid = getCharacterWorldUserIdentityId(rel.toCharacterId);
    if (fromUid && !toUid) {
      const bound = boundUserByCharId.get(rel.toCharacterId);
      if (bound?.id !== fromUid && !resolvePrivacyPolicy(makeUserEntityId(fromUid), makeCharEntityId(rel.toCharacterId)).shareCoarseRelationFacts) {
        continue;
      }
    } else if (toUid && !fromUid) {
      const bound = boundUserByCharId.get(rel.fromCharacterId);
      if (bound?.id !== toUid && !resolvePrivacyPolicy(makeUserEntityId(toUid), makeCharEntityId(rel.fromCharacterId)).shareCoarseRelationFacts) {
        continue;
      }
    }
    const dedup = `${rel.fromCharacterId}->${rel.toCharacterId}:${rel.label}`;
    if (shownExistingKeys.has(dedup)) continue;
    shownExistingKeys.add(dedup);
    const fromCode = nodeIdToCode.get(rel.fromCharacterId);
    const toCode = nodeIdToCode.get(rel.toCharacterId);
    if (!fromCode || !toCode) continue;
    existingLines.push(`- ${fromCode}(${nameByNodeId.get(rel.fromCharacterId)}) 是 ${toCode}(${nameByNodeId.get(rel.toCharacterId)}) 的「${rel.label}」`);
  }

  // 组装提示词（结构化任务，直接用 simpleLLMCall，不走聊天预设与正则）
  const scopeDesc = options.scope === "current_city"
    ? `仅分析「${getCharacterWorldDisplayName(currentGroup)}」内部关系`
    : "分析全部城市角色（允许同城与跨城连线）";

  const rules = [
    "规则（必须严格遵守）：",
    "1. 只根据下方给出的角色人设、世界书和记忆中【真实存在明确线索】的关系生成候选；没有任何交集或依据的两个节点绝不要硬凑连线。",
    "2. 已有连线的节点对（无论方向）一律跳过，不要重复生成。",
    "3. 同一对节点最多只输出一条最具代表性的关系（from 是 to 的 label），不要同时输出正反两条。",
    options.includeUserRelations
      ? "4. 若涉及用户节点（U开头），只允许连接该角色明确「默认绑定用户」对应的 U 节点，禁止用户与用户之间连线，也不要把某角色误连到其他用户的 U 节点。"
      : "4. 本次仅补齐角色（C开头）之间的关系，不要生成涉及用户节点的连线。",
    "5. label 要简短自然（2~8字，如：亲哥哥、上司、旧友、房东、青梅竹马、恋人），不要写整句。",
    "6. evidence 用一句话（15~50字）说清来自哪段人设、世界书或记忆；source 只能填「人设」「世界书」「记忆」「综合」之一。",
    "7. 若没有可补齐的新关系，直接输出空数组 []。",
    '8. 严禁输出任何解释、前后缀或 Markdown，只输出合法的 JSON 数组，格式为：[{"from":"C1","to":"C2","label":"关系标签","source":"人设","evidence":"简短依据"}]',
  ];

  const userSections: string[] = [
    `补齐范围：${scopeDesc}${options.includeUserRelations ? "（含角色 ↔ 默认绑定用户身份）" : "（仅角色之间）"}`,
  ];
  if (cityDescLines.length > 0) {
    userSections.push(`【城市/世界观设定】\n${cityDescLines.join("\n")}`);
  }
  userSections.push(`【参与角色档案】\n${characterLines.join("\n")}`);
  if (userLines.length > 0) {
    userSections.push(`【参与用户身份】\n${userLines.join("\n")}`);
  }
  if (worldBookPack.lines.length > 0) {
    userSections.push(`【关联世界书摘要】\n${worldBookPack.lines.join("\n")}`);
  }
  if (existingLines.length > 0) {
    userSections.push(`【当前已存在的连线（必须跳过，禁止重复输出）】\n${existingLines.join("\n")}`);
  } else {
    userSections.push("【当前已存在的连线】\n（暂无）");
  }

  const systemPrompt = [
    "你是角色关系图谱整理助手。请根据给定的角色档案、世界书与长期/核心记忆，找出缺失但有明确依据的人物关联。",
    "",
    ...rules,
  ].join("\n");

  const userPrompt = `${userSections.join("\n\n")}\n\n请只输出 JSON 数组：`;
  const promptChars = systemPrompt.length + userPrompt.length;

  const result = await simpleLLMCall(
    apiConfig,
    [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    {
      temperature: 0.3,
      max_tokens: 8192,
      signal: options.signal,
      label: "character-relation-autofill",
    },
  );

  if (options.signal?.aborted) {
    throw new Error("已取消本次分析。");
  }
  if (result.error || !result.content) {
    throw new Error(result.error || "模型返回了空内容，请重试。");
  }

  const rawItems = parseRelationsJsonArray(result.content);

  // 本地二次校验、去重与同城/跨城分类
  const candidates: AutoFillRelationCandidate[] = [];
  const batchSeenPairs = new Set<string>();
  let filteredDuplicateCount = 0;

  // 允许模型偶尔直接填名字而不是短代号时的兜底映射（仅在名字唯一时启用）
  const uniqueNameToNodeId = new Map<string, string>();
  const nameCounts = new Map<string, number>();
  for (const [, name] of nameByNodeId) {
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  for (const [nodeId, name] of nameByNodeId) {
    if (nameCounts.get(name) === 1) {
      uniqueNameToNodeId.set(name, nodeId);
    }
  }

  const resolveNodeRef = (rawRef: unknown): string | null => {
    if (typeof rawRef !== "string") return null;
    const trimmed = rawRef.trim();
    if (!trimmed) return null;
    const upper = trimmed.toUpperCase();
    if (codeToNodeId.has(upper)) return codeToNodeId.get(upper)!;
    if (allParticipantNodeIdSet.has(trimmed)) return trimmed;
    if (uniqueNameToNodeId.has(trimmed)) return uniqueNameToNodeId.get(trimmed)!;
    return null;
  };

  for (let i = 0; i < rawItems.length; i += 1) {
    const raw = rawItems[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const obj = raw as Record<string, unknown>;

    const fromNodeId = resolveNodeRef(obj.from ?? obj.fromId ?? obj.sourceId ?? obj.a);
    const toNodeId = resolveNodeRef(obj.to ?? obj.toId ?? obj.targetId ?? obj.b);
    const label = cleanRelationLabel(obj.label ?? obj.relation ?? obj.type);
    const evidence = truncateText(
      typeof obj.evidence === "string"
        ? obj.evidence
        : (typeof obj.reason === "string" ? obj.reason : ""),
      100,
    );
    const source = normalizeEvidenceSource(obj.source ?? obj.fromSource);

    if (!fromNodeId || !toNodeId || !label || fromNodeId === toNodeId) continue;

    const fromUserId = getCharacterWorldUserIdentityId(fromNodeId);
    const toUserId = getCharacterWorldUserIdentityId(toNodeId);
    const fromIsUser = Boolean(fromUserId);
    const toIsUser = Boolean(toUserId);

    // 禁止用户 ↔ 用户，禁止未开启用户关联时输出用户节点
    if (fromIsUser && toIsUser) continue;
    if (!options.includeUserRelations && (fromIsUser || toIsUser)) continue;

    // 防串户强校验：角色 ↔ 用户节点只允许连接该角色的默认绑定用户
    if (fromIsUser && !toIsUser) {
      const bound = boundUserByCharId.get(toNodeId);
      if (!bound || bound.id !== fromUserId) continue;
    } else if (toIsUser && !fromIsUser) {
      const bound = boundUserByCharId.get(fromNodeId);
      if (!bound || bound.id !== toUserId) continue;
    }

    const pairKey = makePairKey(fromNodeId, toNodeId);
    if (existingPairKeys.has(pairKey) || batchSeenPairs.has(pairKey)) {
      filteredDuplicateCount += 1;
      continue;
    }

    const fromWorld = fromIsUser ? null : (worldByCharId.get(fromNodeId) ?? null);
    const toWorld = toIsUser ? null : (worldByCharId.get(toNodeId) ?? null);

    let isCrossWorld = false;
    let targetWorld: CharacterWorldGroup | null = null;

    if (fromIsUser || toIsUser) {
      targetWorld = fromWorld || toWorld;
      if (!targetWorld) continue;
      isCrossWorld = false;
    } else {
      if (!fromWorld || !toWorld) continue;
      if (fromWorld.id === toWorld.id) {
        isCrossWorld = false;
        targetWorld = fromWorld;
      } else {
        if (options.scope === "current_city") continue;
        isCrossWorld = true;
        targetWorld = null;
      }
    }

    batchSeenPairs.add(pairKey);
    candidates.push({
      id: `autofill_${Date.now()}_${i}`,
      fromNodeId,
      toNodeId,
      fromName: nameByNodeId.get(fromNodeId) || "?",
      toName: nameByNodeId.get(toNodeId) || "?",
      fromIsUser,
      toIsUser,
      fromWorldId: fromWorld?.id ?? targetWorld?.id ?? null,
      toWorldId: toWorld?.id ?? targetWorld?.id ?? null,
      fromWorldName: fromWorld ? getCharacterWorldDisplayName(fromWorld) : (targetWorld ? getCharacterWorldDisplayName(targetWorld) : ""),
      toWorldName: toWorld ? getCharacterWorldDisplayName(toWorld) : (targetWorld ? getCharacterWorldDisplayName(targetWorld) : ""),
      isCrossWorld,
      targetWorldId: targetWorld?.id ?? null,
      targetWorldName: targetWorld ? getCharacterWorldDisplayName(targetWorld) : "",
      label,
      source,
      evidence: evidence || "基于已配置的角色资料与背景推导。",
    });
  }

  return {
    candidates,
    filteredDuplicateCount,
    stats: {
      characterCount: targetChars.length,
      userCount: targetUsers.length,
      existingRelationCount: existingPairKeys.size,
      worldBookEntryCount: worldBookPack.entryCount,
      memoryEntryCount: memoryPack.totalEntryCount,
      promptChars,
    },
  };
}
