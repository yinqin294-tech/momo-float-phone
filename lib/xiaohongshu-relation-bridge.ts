// lib/xiaohongshu-relation-bridge.ts
// 小红书 ↔ 「角色」APP 关系网与重要 NPC 联动桥接层：
// 1. 读取「角色」APP 同城关系（ai_phone_character_worlds_v1）与跨城关系（ai_phone_cross_world_relations_v1）；
// 2. 为自动刷帖/浏览挑帖提供关系网权重加成，并在点赞/评论/回评提示词中精简注入双方关系设定；
// 3. 为主要角色发帖/评论补全读取关联的重要 NPC（Character.npcConfig / 配角与 NPC 标签 + 世界关系连线），
//    按需复用或创建当前世界共享池轻量 NPC 账号（严格防重名冲突，且避免被重复克隆清理误删）。

import { loadCharacters } from "./character-storage";
import type { Character } from "./character-types";
import {
  getCharacterWorldUserIdentityId,
  listAllRelationsForNode,
} from "./character-world-storage";
import {
  isTaggedNpcCharacter,
  listAssociatedNpcsForCharacter,
  resolveEffectiveNpcConfig,
} from "./world-map-presence";
import type { XiaohongshuNote } from "./xiaohongshu-types";
import {
  generateUniqueXhsId,
  getCharacterXhsRosterEntry,
  isCharacterInXhsWorld,
  loadXhsAccountsBucket,
  pickXhsDefaultAvatar,
  saveXhsAccountsBucket,
} from "./xiaohongshu-v2-storage";
import type { XhsAccountProfile, XhsNoteV2 } from "./xiaohongshu-v2-types";

export const XHS_REL_NPC_ACCOUNT_PREFIX = "xhs_rel_npc_";

export type XhsCharacterRelationInfo = {
  hasRelation: boolean;
  relationSummary: string;
  targetName: string;
  targetBrief?: string;
  isCrossWorld: boolean;
};

export type XhsImportantNpcCandidate = {
  npcCharacter: Character;
  relationLabel: string;
  npcKind: "major" | "fixed";
  brief: string;
};

function cleanBrief(value: unknown, maxLen: number): string {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

/** 提取小红书笔记的公开角色作者 ID（未掉马的隐藏马甲严禁透底，一律返回 null） */
export function resolvePublicCharacterIdForXhsNote(note: XiaohongshuNote | null | undefined): string | null {
  if (!note) return null;
  if (note.source !== "character") return null;
  const v2 = note as XhsNoteV2;
  if (v2.hiddenCharacterId) return null;
  return note.authorId || null;
}

/** 从轻量关系网 NPC 账号 ID 中解析原始角色卡 ID */
export function extractLinkedNpcCharacterIdFromAccountId(accountId?: string | null): string | null {
  if (!accountId || !accountId.startsWith(XHS_REL_NPC_ACCOUNT_PREFIX)) return null;
  return accountId.slice(XHS_REL_NPC_ACCOUNT_PREFIX.length) || null;
}

/**
 * 查询两位角色（或角色与配角/重要 NPC）在「角色」APP 关系网中的真实关系设定：
 * - 汇总同城关系连线、跨城关系连线以及 npcConfig.relatedCharacterId 显式联动。
 */
export function getXhsCharacterPairRelation(
  viewerCharId: string,
  targetCharId: string,
  allCharacters = loadCharacters(),
): XhsCharacterRelationInfo | null {
  if (!viewerCharId || !targetCharId || viewerCharId === targetCharId) return null;
  if (getCharacterWorldUserIdentityId(targetCharId) || getCharacterWorldUserIdentityId(viewerCharId)) {
    return null;
  }

  const charById = new Map(allCharacters.map(c => [c.id, c]));
  const viewer = charById.get(viewerCharId);
  const target = charById.get(targetCharId);
  if (!viewer || !target) return null;

  const relations = listAllRelationsForNode(viewerCharId).filter(
    rel =>
      (rel.fromCharacterId === viewerCharId && rel.toCharacterId === targetCharId)
      || (rel.fromCharacterId === targetCharId && rel.toCharacterId === viewerCharId),
  );

  const clauses: string[] = [];
  let isCrossWorld = false;

  for (const rel of relations) {
    if (rel.crossWorld) isCrossWorld = true;
    const label = rel.label.trim();
    if (!label) continue;
    if (rel.fromCharacterId === viewerCharId) {
      clauses.push(`你是${target.name}的「${label}」`);
    } else {
      clauses.push(`${target.name}是你的「${label}」`);
    }
  }

  // 兜底检查双方 npcConfig 显式关联（例如尚未在画布拉线但已设置「关联角色 + 关系」）
  if (clauses.length === 0) {
    const targetNpc = resolveEffectiveNpcConfig(target, charById);
    if (targetNpc?.enabled && targetNpc.relatedCharacterId === viewerCharId) {
      clauses.push(`${target.name}是你的「${targetNpc.relationToChar || "重要关联人"}」`);
    }
    const viewerNpc = resolveEffectiveNpcConfig(viewer, charById);
    if (viewerNpc?.enabled && viewerNpc.relatedCharacterId === targetCharId) {
      clauses.push(`你是${target.name}的「${viewerNpc.relationToChar || "重要关联人"}」`);
    }
  }

  if (clauses.length === 0) return null;

  const targetBrief = cleanBrief(target.briefPersona || target.personality, 88) || undefined;
  return {
    hasRelation: true,
    relationSummary: Array.from(new Set(clauses)).join("；"),
    targetName: target.name,
    targetBrief,
    isCrossWorld,
  };
}

/**
 * 为小红书评论 / 点赞 / 回评 / @回复构造精简的双方关系提示块：
 * - 仅在当前角色与帖子作者（或被回复评论作者）存在明确关系时输出；无关系返回空串。
 */
export function buildXhsPairRelationPromptHint(
  viewerCharId: string,
  note: XiaohongshuNote,
  targetCommentAuthor?: { authorType?: string; authorId?: string; authorAccountId?: string },
): string {
  if (!viewerCharId || !note) return "";
  const allChars = loadCharacters();
  const lines: string[] = [];
  const seenTargets = new Set<string>();

  const pushTarget = (targetCharId: string | null, roleDesc: string) => {
    if (!targetCharId || targetCharId === viewerCharId || seenTargets.has(targetCharId)) return;
    const info = getXhsCharacterPairRelation(viewerCharId, targetCharId, allChars);
    if (!info) return;
    seenTargets.add(targetCharId);
    const crossTag = info.isCrossWorld ? "（跨城关系）" : "";
    const briefPart = info.targetBrief ? `；对方印象：${info.targetBrief}` : "";
    lines.push(`- ${roleDesc}「${info.targetName}」：${info.relationSummary}${crossTag}${briefPart}`);
  };

  // 1) 帖子作者（公开角色帖，或关系网重要 NPC 帖）
  const postCharId =
    resolvePublicCharacterIdForXhsNote(note)
    ?? extractLinkedNpcCharacterIdFromAccountId((note as XhsNoteV2).authorAccountId || note.authorId);
  pushTarget(postCharId, "这篇笔记的作者");

  // 2) 被回复评论作者（若为公开角色或关系网重要 NPC）
  if (targetCommentAuthor) {
    const commentCharId =
      targetCommentAuthor.authorType === "character"
        ? (targetCommentAuthor.authorId || null)
        : extractLinkedNpcCharacterIdFromAccountId(targetCommentAuthor.authorAccountId || targetCommentAuthor.authorId);
    pushTarget(commentCharId, "你要回复的评论者");
  }

  if (lines.length === 0) return "";
  return [
    "<xiaohongshu_relation_hint>",
    "你与当前互动对象在现实世界存在以下已知关系（请自然以你们真实熟识度、称呼与相处口吻互动，切勿生硬播报设定）：",
    ...lines,
    "</xiaohongshu_relation_hint>",
  ].join("\n");
}

/**
 * 为角色刷信息流（activity）重排候选笔记顺序并生成熟人关系提示：
 * - 有关系的公开角色帖子优先排前，提高刷到并互动的概率；
 * - 汇总本批信息流里出现的关联角色关系，供角色自然认出并互动。
 */
export function buildXhsFeedRelationContextHint(
  viewerCharId: string,
  notes: XiaohongshuNote[],
  prioritizeRelation = true,
): { orderedNotes: XiaohongshuNote[]; hintBlock: string } {
  if (!viewerCharId || notes.length === 0) {
    return { orderedNotes: notes, hintBlock: "" };
  }
  const allChars = loadCharacters();
  const relatedNotes: XiaohongshuNote[] = [];
  const otherNotes: XiaohongshuNote[] = [];
  const relationLines: string[] = [];
  const seenCharIds = new Set<string>();

  for (const note of notes) {
    const authorCharId =
      resolvePublicCharacterIdForXhsNote(note)
      ?? extractLinkedNpcCharacterIdFromAccountId((note as XhsNoteV2).authorAccountId || note.authorId);
    const rel = authorCharId ? getXhsCharacterPairRelation(viewerCharId, authorCharId, allChars) : null;
    if (rel) {
      relatedNotes.push(note);
      if (!seenCharIds.has(authorCharId!) && relationLines.length < 6) {
        seenCharIds.add(authorCharId!);
        const brief = rel.targetBrief ? `（${rel.targetBrief.slice(0, 48)}）` : "";
        relationLines.push(`- 账号「${note.authorName}」即「${rel.targetName}」：${rel.relationSummary}${brief}`);
      }
    } else {
      otherNotes.push(note);
    }
  }

  const orderedNotes = prioritizeRelation && relatedNotes.length > 0
    ? [...relatedNotes, ...otherNotes]
    : notes;

  if (relationLines.length === 0) {
    return { orderedNotes, hintBlock: "" };
  }

  const hintBlock = [
    "<xiaohongshu_feed_relations>",
    "当前信息流里出现以下与你有明确现实关系的熟人账号（刷到时可按真实关系自然互动或调侃，勿生硬播报设定）：",
    ...relationLines,
    "</xiaohongshu_feed_relations>",
  ].join("\n");

  return { orderedNotes, hintBlock };
}

/**
 * 自动刷小红书挑帖器：
 * - 在已通过世界白名单与 4B 权限硬拦截的候选笔记中，按「刷到概率 + 关系网优先加成」抽选目标笔记；
 * - 开启 prioritizeRelation 时，与当前角色有关系的公开角色帖子获得显著刷到概率加成与 3.5x 抽选权重。
 */
export function pickXhsBrowseNoteWithRelationBoost(params: {
  viewerCharId: string;
  candidates: XiaohongshuNote[];
  baseSeePostProb: number;
  prioritizeRelation: boolean;
}): { note: XiaohongshuNote; hasRelation: boolean } | null {
  const { viewerCharId, candidates, baseSeePostProb, prioritizeRelation } = params;
  if (candidates.length === 0 || baseSeePostProb <= 0) return null;

  const allChars = loadCharacters();
  const seenPool: Array<{ note: XiaohongshuNote; hasRelation: boolean; weight: number }> = [];

  for (let idx = 0; idx < candidates.length; idx += 1) {
    const note = candidates[idx];
    const authorCharId =
      resolvePublicCharacterIdForXhsNote(note)
      ?? extractLinkedNpcCharacterIdFromAccountId((note as XhsNoteV2).authorAccountId || note.authorId);
    const hasRelation = Boolean(
      authorCharId && getXhsCharacterPairRelation(viewerCharId, authorCharId, allChars)?.hasRelation,
    );

    const effectiveProb =
      prioritizeRelation && hasRelation
        ? Math.min(96, Math.max(baseSeePostProb + 30, Math.round(baseSeePostProb * 1.65)))
        : baseSeePostProb;

    if (Math.random() * 100 < effectiveProb) {
      // 越新的帖子略微靠前，同时有关系的角色获得显著权重加成
      const recencyFactor = Math.max(0.55, 1 - idx * 0.03);
      const relationFactor = prioritizeRelation && hasRelation ? 3.5 : 1;
      seenPool.push({
        note,
        hasRelation,
        weight: recencyFactor * relationFactor,
      });
    }
  }

  if (seenPool.length === 0) return null;

  const totalWeight = seenPool.reduce((sum, item) => sum + item.weight, 0);
  let roll = Math.random() * totalWeight;
  for (const item of seenPool) {
    roll -= item.weight;
    if (roll <= 0) {
      return { note: item.note, hasRelation: item.hasRelation };
    }
  }
  const fallback = seenPool[0];
  return { note: fallback.note, hasRelation: fallback.hasRelation };
}

/**
 * 收集与发帖主角色关联的「重要 NPC / 配角」名单（严格遵守当前小红书世界隔离）：
 * - 来源 1：lib/world-map-presence.ts 的 listAssociatedNpcsForCharacter（直接关联主要 NPC + 同世界关系固定 NPC）；
 * - 来源 2：角色关系网（同城/跨城）中连线的配角/NPC 角色卡（带配角/NPC 标签或 npcConfig.enabled）；
 * - 过滤掉已在该笔记下评论过、或被当前世界 excludedCharacterIds 隔离的 NPC。
 */
export function listImportantNpcsForCharacterInXhs(
  worldviewId: string,
  authorCharId: string,
  options?: {
    excludeNames?: string[];
    excludeAccountIds?: string[];
    allCharacters?: Character[];
  },
): XhsImportantNpcCandidate[] {
  if (!authorCharId) return [];
  const allCharacters = options?.allCharacters ?? loadCharacters();
  const charById = new Map(allCharacters.map(c => [c.id, c]));
  const excludedNameSet = new Set((options?.excludeNames ?? []).map(n => n.trim().toLowerCase()).filter(Boolean));
  const excludedAccSet = new Set((options?.excludeAccountIds ?? []).filter(Boolean));

  const collected = new Map<string, XhsImportantNpcCandidate>();

  const tryAdd = (npcChar: Character | undefined, relationLabel: string, npcKind: "major" | "fixed") => {
    if (!npcChar || npcChar.id === authorCharId) return;
    if (!isCharacterInXhsWorld(worldviewId, npcChar.id)) return;
    if (excludedNameSet.has(npcChar.name.trim().toLowerCase())) return;
    if (excludedAccSet.has(`${XHS_REL_NPC_ACCOUNT_PREFIX}${npcChar.id}`) || excludedAccSet.has(npcChar.id)) return;

    const existing = collected.get(npcChar.id);
    if (existing) {
      if (npcKind === "major" && existing.npcKind !== "major") {
        collected.set(npcChar.id, { ...existing, npcKind: "major" });
      }
      return;
    }
    collected.set(npcChar.id, {
      npcCharacter: npcChar,
      relationLabel: relationLabel.trim() || "熟人",
      npcKind,
      brief: cleanBrief(npcChar.briefPersona || npcChar.personality || npcChar.persona, 120),
    });
  };

  // 1) 来自世界 NPC 联动配置（主要 NPC 优先，其次带关系的固定 NPC）
  const associated = listAssociatedNpcsForCharacter(authorCharId, allCharacters);
  for (const item of associated) {
    const npcChar = charById.get(item.npcId);
    if (!npcChar) continue;
    // 仅纳入直接关联的主要 NPC 或明确存在关系标签的固定 NPC，避免拉入毫无交集的纯店铺背景板
    if (item.npcKind === "major" || item.relationToChar?.trim()) {
      tryAdd(npcChar, item.relationToChar || "身边人", item.npcKind);
    }
  }

  // 2) 来自「角色」APP 关系连线中指向配角/NPC 标签角色的连线
  const rels = listAllRelationsForNode(authorCharId);
  for (const rel of rels) {
    const otherId = rel.fromCharacterId === authorCharId ? rel.toCharacterId : rel.fromCharacterId;
    if (!otherId || getCharacterWorldUserIdentityId(otherId)) continue;
    const other = charById.get(otherId);
    if (!other) continue;
    const effectiveNpc = resolveEffectiveNpcConfig(other, charById);
    if (!effectiveNpc?.enabled && !isTaggedNpcCharacter(other)) continue;
    tryAdd(other, rel.label || effectiveNpc?.relationToChar || "熟人", effectiveNpc?.npcKind ?? "major");
  }

  return Array.from(collected.values()).sort((a, b) => {
    const scoreA = a.npcKind === "major" ? 2 : 1;
    const scoreB = b.npcKind === "major" ? 2 : 1;
    return scoreB - scoreA || a.npcCharacter.name.localeCompare(b.npcCharacter.name);
  });
}

/**
 * 为「重要 NPC / 配角」复用或按需创建当前世界共享池轻量 NPC 账号：
 * - 若该角色已在当前世界有公开小红书账号，直接复用；
 * - 否则复用/创建 id = `xhs_rel_npc_<npcChar.id>` 且带 `linkedNpcCharacterId` 的轻量账号，
 *   避免与真实主角重名冲突，且不会被 `cleanupDuplicateCharacterCloneNpcs` 误删。
 */
export function ensureLightweightXhsAccountForImportantNpc(
  ownerUserId: string,
  npcChar: Character,
  relationLabel: string,
  relatedCharName: string,
): XhsAccountProfile {
  const accountsBucket = loadXhsAccountsBucket(ownerUserId);

  // 1) 若已有正式公开角色号，直接复用
  const roster = getCharacterXhsRosterEntry(ownerUserId, npcChar.id, accountsBucket);
  if (roster.publicAccount) {
    return roster.publicAccount;
  }

  // 2) 若已建过轻量关系 NPC 号，直接复用
  const relAccountId = `${XHS_REL_NPC_ACCOUNT_PREFIX}${npcChar.id}`;
  const existing = accountsBucket.accounts[relAccountId];
  if (existing) {
    return existing;
  }

  // 3) 防重名冲突：避免与「其他」非 NPC 主角真名或已有公开账号撞名
  const allChars = loadCharacters();
  const reservedMainNames = new Set<string>();
  for (const ch of allChars) {
    if (ch.id === npcChar.id) continue;
    if (isTaggedNpcCharacter(ch) || ch.npcConfig?.enabled) continue;
    reservedMainNames.add(ch.name.trim().toLowerCase());
  }
  for (const acc of Object.values(accountsBucket.accounts)) {
    if (acc.linkedCharacterId && acc.linkedCharacterId !== npcChar.id && acc.kind === "character_main") {
      reservedMainNames.add(acc.nickname.trim().toLowerCase());
    }
  }

  let nickname = npcChar.name.trim().slice(0, 32) || "熟人网友";
  if (reservedMainNames.has(nickname.toLowerCase())) {
    const suffix = relationLabel.trim().slice(0, 4) || "日常";
    nickname = `${nickname.slice(0, 24)}·${suffix}`;
  }

  const now = new Date().toISOString();
  const uniqueXhsId = generateUniqueXhsId(accountsBucket, undefined, `rel_npc:${npcChar.id}:${nickname}`, relAccountId);
  const bio =
    cleanBrief(npcChar.briefPersona || npcChar.personality, 120)
    || `${relatedCharName}的${relationLabel || "熟人"}，偶尔刷刷小红书。`;
  const tags = Array.from(
    new Set([relationLabel.trim().slice(0, 12), ...(npcChar.tags ?? []).map(t => t.trim().slice(0, 12))].filter(Boolean)),
  ).slice(0, 4);

  const profile: XhsAccountProfile = {
    id: relAccountId,
    xhsId: uniqueXhsId,
    kind: "npc",
    ownerUserId,
    linkedNpcCharacterId: npcChar.id,
    nickname,
    avatar: npcChar.avatar || pickXhsDefaultAvatar(`rel_npc:${npcChar.id}`),
    bio,
    gender: "♀",
    ipLocation: "同城",
    tags: tags.length > 0 ? tags : ["日常"],
    followerCount: 48 + (npcChar.id.charCodeAt(npcChar.id.length - 1) % 180),
    followingCount: 36 + (npcChar.id.charCodeAt(0) % 90),
    likedAndSavedCount: 160,
    wealthLevel: 6,
    hasFanGroup: false,
    generationState: "generated",
    createdAt: now,
    updatedAt: now,
  };

  accountsBucket.accounts[relAccountId] = profile;
  saveXhsAccountsBucket(ownerUserId, accountsBucket);
  return profile;
}

/**
 * 为主角色帖子的 NPC 补评 / 加载更多评论链路构造可选的「关联重要 NPC 提示」与账号回填表：
 * - 不额外消耗 LLM 调用，让现有路人补评自然顺带安排 1 位尚未出镜的重要 NPC 带着关系与口吻现身。
 */
export function buildImportantNpcHintsForCharacterPost(
  worldviewId: string,
  ownerUserId: string,
  note: XiaohongshuNote,
): {
  hintsBlock: string;
  npcAccountByName: Map<string, XhsAccountProfile>;
} {
  const npcAccountByName = new Map<string, XhsAccountProfile>();
  const authorCharId = resolvePublicCharacterIdForXhsNote(note);
  if (!authorCharId) return { hintsBlock: "", npcAccountByName };

  const allChars = loadCharacters();
  const authorChar = allChars.find(c => c.id === authorCharId);
  if (!authorChar) return { hintsBlock: "", npcAccountByName };

  const existingNames = note.comments.map(c => c.authorName);
  const existingAccIds = note.comments.map(c => c.authorAccountId || c.authorId);
  const candidates = listImportantNpcsForCharacterInXhs(worldviewId, authorCharId, {
    excludeNames: existingNames,
    excludeAccountIds: existingAccIds,
    allCharacters: allChars,
  }).slice(0, 2);

  if (candidates.length === 0) return { hintsBlock: "", npcAccountByName };

  const lines: string[] = [];
  for (const cand of candidates) {
    const acc = ensureLightweightXhsAccountForImportantNpc(
      ownerUserId,
      cand.npcCharacter,
      cand.relationLabel,
      authorChar.name,
    );
    npcAccountByName.set(acc.nickname.trim().toLowerCase(), acc);
    npcAccountByName.set(cand.npcCharacter.name.trim().toLowerCase(), acc);
    const briefPart = cand.brief ? `（人设/语气：${cand.brief.slice(0, 72)}）` : "";
    lines.push(`- 评论者网名「${acc.nickname}」：TA 是发帖人「${authorChar.name}」的「${cand.relationLabel}」${briefPart}`);
  }

  const hintsBlock = [
    "<xiaohongshu_author_important_npcs>",
    `以下人物是发帖人「${authorChar.name}」现实生活圈里的重要熟人/配角，本次可在评论区中自然安排 1 位现身留一句符合双方真实关系与口吻的评论（直接沿用对应网名，其余评论仍为普通路人）：`,
    ...lines,
    "</xiaohongshu_author_important_npcs>",
  ].join("\n");

  return { hintsBlock, npcAccountByName };
}
