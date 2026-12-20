import type { Character, CharacterNpcConfig, CharacterNpcFollowRule, CharacterNpcKind } from "./character-types";
import { getCharacterWorldGroup, loadCharacterWorldGroups } from "./character-world-storage";
import { timeToMinutes } from "./calendar-utils";
import {
  loadAllFacingAtlases,
  loadFacingAtlas,
  mapCharacterResidence,
  mapResidentIds,
  placeOnMapPage,
  routePoint,
  type FacingAtlas,
  type FacingMapPage,
  type MapPlace,
  type MapPoint,
} from "./facing-map-storage";
import { loadCharacterLifeState } from "./life-engine-storage";
import { saveMemoryEntry } from "./memory-storage";
import type { MemoryEntry } from "./memory-types";
import { loadShopGeo } from "./shop-storage";
import { getCachedAvatarThumb, resolveWorldAvatarSource } from "./avatar-thumb-cache";
import { isCharacterLocationShared, loadWorldScheduleSettings } from "./world-schedule-settings";
import type { WorldActivityState, WorldLocationNode } from "./world-schedule-types";
import { deriveCharacterLocationFromSchedule } from "./world-timeline-query";

// ── 1. 道路匹配（严格规则：有真实道路名才使用，没有则留空，绝不造假路程地名） ────

const ROAD_SNAP_THRESHOLD = 135;

function normalizeKey(text?: string | null): string {
  return (text || "").trim().toLowerCase().replace(/[\s·\-_・,，.。()（）]/g, "");
}

function pointToSegmentDist(p: MapPoint, a: MapPoint, b: MapPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 0.0001) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function nearestRoadVertexIndex(points: MapPoint[], target: MapPoint): { index: number; dist: number } {
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < points.length; i += 1) {
    const d = Math.hypot(points[i].x - target.x, points[i].y - target.y);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
    if (i > 0) {
      const segD = pointToSegmentDist(target, points[i - 1], points[i]);
      if (segD < bestDist) {
        bestDist = segD;
        bestIdx = i;
      }
    }
  }
  return { index: bestIdx, dist: bestDist };
}

/**
 * 在当前地图页的矢量道路中寻找连接起止点的道路。
 * - 若匹配到带有非空 name 的道路，返回真实道路名与沿路折线；
 * - 若未匹配到带名称的道路，roadName 严格返回 ""，路线用起止直连供地图插值。
 */
export function findConnectingRoadForPoints(
  page: FacingMapPage | undefined,
  from: MapPoint,
  to: MapPoint,
): { roadName: string; polyline: MapPoint[] } {
  const roads = page?.vectorLayer?.roads ?? [];
  let best: { roadName: string; polyline: MapPoint[]; score: number } | null = null;

  for (const road of roads) {
    const pts = road.points;
    if (!Array.isArray(pts) || pts.length < 2) continue;
    const nearFrom = nearestRoadVertexIndex(pts, from);
    const nearTo = nearestRoadVertexIndex(pts, to);
    if (nearFrom.dist > ROAD_SNAP_THRESHOLD || nearTo.dist > ROAD_SNAP_THRESHOLD) continue;

    const score = nearFrom.dist + nearTo.dist;
    const roadName = typeof road.name === "string" ? road.name.trim() : "";
    const slice = nearFrom.index <= nearTo.index
      ? pts.slice(nearFrom.index, nearTo.index + 1)
      : [...pts.slice(nearTo.index, nearFrom.index + 1)].reverse();
    const polyline: MapPoint[] = [from, ...slice, to];

    if (!best || (Boolean(roadName) && !best.roadName) || (Boolean(roadName) === Boolean(best.roadName) && score < best.score)) {
      best = { roadName, polyline, score };
    }
  }

  if (best) {
    return { roadName: best.roadName, polyline: best.polyline };
  }
  return { roadName: "", polyline: [from, to] };
}

/** 供日程引擎移动块查询两个地点节点间是否存在真实地图道路名；无则返回 "" */
export function findRoadNameBetweenNodes(
  from?: WorldLocationNode | null,
  to?: WorldLocationNode | null,
): string {
  if (!from || !to) return "";
  if (!from.atlasId || from.atlasId !== to.atlasId) return "";
  if (typeof from.x !== "number" || typeof from.y !== "number" || typeof to.x !== "number" || typeof to.y !== "number") {
    return "";
  }
  try {
    const atlas = loadFacingAtlas(from.atlasId);
    if (!atlas) return "";
    const page = atlas.pages.find(p => p.id === from.pageId) ?? atlas.pages[0];
    if (!page) return "";
    return findConnectingRoadForPoints(page, { x: from.x, y: from.y }, { x: to.x, y: to.y }).roadName;
  } catch {
    return "";
  }
}

/** 根据购物系统虚构城市表（shop:geo）估算跨城路程分钟数 */
export function estimateIntercityMinutesFromShopGeo(fromCity?: string, toCity?: string): number | null {
  const a = normalizeKey(fromCity);
  const b = normalizeKey(toCity);
  if (!a || !b || a === b) return null;
  try {
    const geo = loadShopGeo();
    const cityA = geo.cities.find(c => normalizeKey(c.name) === a || normalizeKey(c.id) === a);
    const cityB = geo.cities.find(c => normalizeKey(c.name) === b || normalizeKey(c.id) === b);
    if (!cityA && !cityB) return 90;
    const diff = cityA && cityB
      ? Math.abs(cityA.distanceLevel - cityB.distanceLevel)
      : Math.max(cityA?.distanceLevel ?? 2, cityB?.distanceLevel ?? 2);
    if (cityA?.region && cityB?.region && normalizeKey(cityA.region) === normalizeKey(cityB.region)) {
      return 55;
    }
    if (diff <= 1) return 75;
    if (diff === 2) return 110;
    return 150;
  } catch {
    return 90;
  }
}

// ── 2. 固定 NPC 营业时间判定（本地规则，零 AI 调用） ────────────────────────────

/** 判断时刻 `now` 是否落在营业时间段内（支持普通时段 09:00-21:00 及跨午夜 20:00-02:00） */
export function isWithinBusinessHours(
  hours: { start: string; end: string } | undefined,
  now = new Date(),
): boolean {
  if (!hours || !hours.start?.trim() || !hours.end?.trim()) return true;
  const startMin = timeToMinutes(hours.start.trim());
  const endMin = timeToMinutes(hours.end.trim());
  if (Number.isNaN(startMin) || Number.isNaN(endMin) || startMin === endMin) return true;
  const nowMin = now.getHours() * 60 + now.getMinutes();
  if (startMin < endMin) {
    return nowMin >= startMin && nowMin < endMin;
  }
  // 跨午夜营业（例如 20:00 ~ 02:00）
  return nowMin >= startMin || nowMin < endMin;
}

// ── 3. 主要 NPC 联动记忆写入（极简短句 + 6 槽循环覆盖 + 60 分钟去重，保证体积很小） ──

const NPC_LINK_MEMORY_SLOTS = 6;
const NPC_LINK_MEMORY_COOLDOWN_MS = 60 * 60_000;
const npcMemorySlotCursor = new Map<string, number>();
const npcLastRecordedMemory = new Map<string, { sig: string; atMs: number }>();

/**
 * 将主要 NPC 与关联 char 的联动轨迹写入该 NPC 的原生长期记忆：
 * - 零 AI 调用；
 * - 每位 NPC 严格使用 6 个固定循环槽位 ID 覆盖写入（总占用 < 1.2KB，不无限膨胀）；
 * - 同一「角色 + 地点 + 活动」60 分钟内去重。
 */
export function recordNpcLinkageMemory(params: {
  npcId: string;
  npcName: string;
  relatedCharacterId: string;
  relatedCharacterName: string;
  relationToChar?: string;
  locationName?: string;
  activity: string;
  now?: Date;
}): boolean {
  const now = params.now ?? new Date();
  const cleanActivity = params.activity.trim().slice(0, 26);
  const cleanLoc = (params.locationName || "").trim().slice(0, 18);
  if (!params.npcId || !cleanActivity) return false;

  const sig = `${params.relatedCharacterId}|${cleanLoc}|${cleanActivity}`;
  const prev = npcLastRecordedMemory.get(params.npcId);
  if (prev && prev.sig === sig && now.getTime() - prev.atMs < NPC_LINK_MEMORY_COOLDOWN_MS) {
    return false;
  }
  npcLastRecordedMemory.set(params.npcId, { sig, atMs: now.getTime() });

  const cursor = npcMemorySlotCursor.get(params.npcId) ?? 0;
  const slot = cursor % NPC_LINK_MEMORY_SLOTS;
  npcMemorySlotCursor.set(params.npcId, cursor + 1);

  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  const hh = String(now.getHours()).padStart(2, "0");
  const mi = String(now.getMinutes()).padStart(2, "0");
  const locPart = cleanLoc ? `在${cleanLoc}` : "";
  const content = `${mm}-${dd} ${hh}:${mi} 与${params.relatedCharacterName}${locPart}：${cleanActivity}`.slice(0, 56);
  const nowIso = now.toISOString();

  const entry: MemoryEntry = {
    id: `npc_link_${params.npcId}_${slot}`,
    characterId: params.npcId,
    sourceApp: "calendar",
    type: "long_term",
    content,
    importance: 0.56,
    createdAt: nowIso,
    updatedAt: nowIso,
    metadata: {
      kind: "world_npc_link",
      relatedCharacterId: params.relatedCharacterId,
      relation: params.relationToChar || undefined,
      slot,
    },
  };

  void saveMemoryEntry(entry).catch(() => {
    // 非浏览器环境或 IDB 暂不可用时静默跳过，绝不影响地图渲染
  });
  return true;
}

export function resetNpcLinkageMemoryThrottle(): void {
  npcLastRecordedMemory.clear();
  npcMemorySlotCursor.clear();
}

// ── 4. 地图实体派生与同屏聚合（位置永不单独存储） ────────────────────────────────

export type MapPresenceEntityKind = "character" | "fixed_npc" | "major_npc";

export type MapPresenceEntity = {
  id: string;
  kind: MapPresenceEntityKind;
  name: string;
  avatar: string | null;
  point: MapPoint;
  placeId?: string;
  placeName?: string;
  activity: string;
  activityState?: WorldActivityState;
  isMoving: boolean;
  moveProgress?: number;
  moveRoute?: MapPoint[];
  roadName?: string;
  fromPlaceName?: string;
  toPlaceName?: string;
  relatedCharacterId?: string;
  relatedCharacterName?: string;
  relationToChar?: string;
  followRule?: CharacterNpcFollowRule;
  businessHours?: { start: string; end: string };
  canTriggerStory?: boolean;
  priorityScore: number;
};

export type MapPresenceCluster = {
  id: string;
  point: MapPoint;
  placeId?: string;
  placeName?: string;
  members: MapPresenceEntity[];
};

export type DerivedMapPresenceResult = {
  /** 直接展示的独立实体（含移动中角色与未超限停留实体） */
  singles: MapPresenceEntity[];
  /** 超出同屏上限或同地点拥挤时聚合的簇（渲染为主头像 + "+N" 角标） */
  clusters: MapPresenceCluster[];
  /** 全部可感知的派生实体（供详情卡/筛选展示） */
  allEntities: MapPresenceEntity[];
  /** 因「位置不可见/未共享」被隐藏的开启生活系统角色数 */
  hiddenByVisibilityCount: number;
  /** 本地图当前活跃的 NPC 总数（便于地图顶栏开关展示数量） */
  npcCount?: number;
  computedAt: string;
};

function findPlaceByNodeIdOrName(
  atlas: FacingAtlas,
  page: FacingMapPage,
  nodeId?: string,
  name?: string,
): MapPlace | undefined {
  if (nodeId) {
    const rawPlaceId = nodeId.startsWith("map:") ? nodeId.split(":")[2] : nodeId;
    if (rawPlaceId) {
      const mapped = placeOnMapPage(atlas, rawPlaceId, page.id);
      if (mapped) return mapped;
    }
  }
  const key = normalizeKey(name);
  if (!key) return undefined;
  const exact = page.places.find(p => normalizeKey(p.name) === key);
  if (exact) return exact;
  if (key.length >= 2) {
    return page.places.find(p => {
      const pk = normalizeKey(p.name);
      return pk.length >= 2 && (pk.includes(key) || key.includes(pk));
    });
  }
  return undefined;
}

function findHomePlaceForCharacter(atlas: FacingAtlas, page: FacingMapPage, characterId: string): MapPlace | undefined {
  for (const p of atlas.pages) {
    const home = p.places.find(place => place.homeCharacterIds?.includes(characterId));
    if (home) {
      const projected = placeOnMapPage(atlas, home.id, page.id);
      if (projected) return projected;
    }
  }
  return page.places.find(p => p.category === "home");
}

function findWorkPlaceFallback(page: FacingMapPage): MapPlace | undefined {
  return page.places.find(p => p.category === "work");
}

/** 固定 NPC 未手动绑定地图节点时，按身份/人设关键词智能匹配当前页的对应场所 */
function findFallbackPlaceForFixedNpc(
  npc: Character,
  cfg: CharacterNpcConfig,
  page: FacingMapPage,
): MapPlace | undefined {
  if (page.places.length === 0) return undefined;
  const hintText = `${cfg.relationToChar || ""} ${cfg.defaultLocationName || ""} ${npc.name} ${npc.briefPersona || npc.personality || ""}`;

  // 1. 优先按具体行业词匹配地点名
  const keywordRules: Array<{ re: RegExp; placeRe: RegExp; categories: Array<MapPlace["category"]> }> = [
    { re: /咖啡|奶茶|茶馆|甜品|烘焙|面包|调酒|酒吧|酒馆|餐|厨|拉面|饭店|食堂/, placeRe: /咖啡|奶茶|茶|甜品|烘焙|酒|餐|食|馆|厅|居酒/, categories: ["food"] },
    { re: /花店|花艺|书店|商店|便利店|超市|买手|服装|理发|美发|美容|掌柜|摊主|店主|店长|老板娘|收银/, placeRe: /店|坊|铺|市|商场|百货|街|馆/, categories: ["shop", "food"] },
    { re: /医生|护士|药师|诊所|医院|律师|前台|职员|秘书|助理|导师|老师|教授/, placeRe: /医院|诊所|公司|办公|大楼|事务所|学校|学院|中心/, categories: ["work", "culture"] },
    { re: /酒店|民宿|前台|礼宾/, placeRe: /酒店|宾馆|民宿|公寓/, categories: ["hotel"] },
    { re: /公园|园林|美术|画廊|图书|博物|剧院/, placeRe: /公园|画廊|图书|博物|剧|广场/, categories: ["culture", "park", "landmark"] },
  ];

  for (const rule of keywordRules) {
    if (!rule.re.test(hintText)) continue;
    const byName = page.places.find(p => rule.placeRe.test(`${p.name} ${p.description || ""}`));
    if (byName) return byName;
    const byCat = page.places.find(p => p.category && rule.categories.includes(p.category));
    if (byCat) return byCat;
  }

  // 2. 兜底匹配非居家公共场所（按 NPC id 稳定分散，不全部堆在同一个点）
  const publicPlaces = page.places.filter(p => p.category !== "home" && p.category !== "room");
  if (publicPlaces.length > 0) {
    let hash = 0;
    for (let i = 0; i < npc.id.length; i += 1) hash = (hash * 31 + npc.id.charCodeAt(i)) >>> 0;
    return publicPlaces[hash % publicPlaces.length];
  }
  return undefined;
}

export type CharacterAssociatedNpcSummary = {
  npcId: string;
  name: string;
  npcKind: CharacterNpcKind;
  relationToChar?: string;
  followRule?: CharacterNpcFollowRule;
  defaultLocationName?: string;
  businessHours?: { start: string; end: string };
  brief?: string;
};

/**
 * 收集与指定角色同世界的关联主要 NPC 及营业/常驻固定 NPC 名单，
 * 供日程引擎生成合理互动（写入 companions）并同步驱动跟随 NPC 的地图落位。
 */
export function listAssociatedNpcsForCharacter(
  characterId: string,
  allCharacters: Character[],
): CharacterAssociatedNpcSummary[] {
  const charById = new Map(allCharacters.map(c => [c.id, c]));
  const worldGroup = getCharacterWorldGroup(characterId);
  const worldMemberSet = worldGroup ? new Set(worldGroup.memberIds) : null;
  const charResidenceWorld = mapCharacterResidence(characterId);
  const results: CharacterAssociatedNpcSummary[] = [];

  for (const cand of allCharacters) {
    if (cand.id === characterId) continue;
    const cfg = resolveEffectiveNpcConfig(cand, charById);
    if (!cfg?.enabled) continue;

    // 严格同世界隔离：若处于不同世界组则跳过
    const candWorld = mapCharacterResidence(cand.id) ?? getCharacterWorldGroup(cand.id)?.id;
    if (charResidenceWorld && candWorld && candWorld !== charResidenceWorld) continue;
    if (worldMemberSet && !worldMemberSet.has(cand.id) && cfg.relatedCharacterId !== characterId) continue;

    const isDirectMajor = cfg.npcKind === "major" && cfg.relatedCharacterId === characterId;
    const hasRelationWithChar = Boolean(
      worldGroup?.relations.some(
        r => (r.fromCharacterId === cand.id && r.toCharacterId === characterId)
          || (r.toCharacterId === cand.id && r.fromCharacterId === characterId),
      ),
    );

    if (isDirectMajor || hasRelationWithChar || cfg.npcKind === "fixed") {
      const directRel = worldGroup?.relations.find(
        r => (r.fromCharacterId === cand.id && r.toCharacterId === characterId)
          || (r.toCharacterId === cand.id && r.fromCharacterId === characterId),
      );
      results.push({
        npcId: cand.id,
        name: cand.name,
        npcKind: cfg.npcKind,
        relationToChar: cfg.relationToChar || directRel?.label,
        followRule: cfg.followRule,
        defaultLocationName: cfg.defaultLocationName,
        businessHours: cfg.businessHours,
        brief: (cand.briefPersona || cand.personality || "").trim().slice(0, 40) || undefined,
      });
    }
  }

  // 直接关联的主要 NPC 排在固定 NPC 之前
  results.sort((a, b) => {
    const scoreA = a.npcKind === "major" ? 2 : 1;
    const scoreB = b.npcKind === "major" ? 2 : 1;
    return scoreB - scoreA || a.name.localeCompare(b.name);
  });
  return results;
}

/** 复用「角色」APP 已有的配角/NPC 标签区分 */
export function isTaggedNpcCharacter(char: Pick<Character, "tags">): boolean {
  const tags = char.tags ?? [];
  return tags.some(t => {
    const k = t.trim().toLowerCase();
    return k === "配角" || k === "npc" || k === "固定npc" || k === "主要npc";
  });
}

/** 根据「角色」APP 世界关系连线里的关系标签自动推断 NPC 类型与跟随规则 */
export function inferNpcBehaviorFromRelationLabel(label?: string): {
  npcKind: CharacterNpcKind;
  followRule: CharacterNpcFollowRule;
} {
  const text = (label || "").trim();
  if (/店长|店主|老板娘|服务员|咖啡师|花店|医生|护士|前台|收银|摊主|掌柜|调酒师|理发师/.test(text)) {
    return { npcKind: "fixed", followRule: "none" };
  }
  if (/司机|专车|保镖|随从|护卫/.test(text)) {
    return { npcKind: "major", followRule: "on_call" };
  }
  if (/助理|秘书|同事|下属|搭档|合伙|上司|老板|导师|经纪人/.test(text)) {
    return { npcKind: "major", followRule: "work" };
  }
  if (/保姆|阿姨|管家|佣人|室友|同居|家人|父母|母亲|父亲|妈妈|爸爸|哥哥|弟弟|姐姐|妹妹|亲兄|亲弟|亲姐|亲妹/.test(text)) {
    return { npcKind: "major", followRule: "home" };
  }
  return { npcKind: "major", followRule: "companion" };
}

/**
 * 读取角色在「角色」APP 关系网中已有的关联主角色与关系标签，
 * 让 NPC 直接套用现有配角标签和关系连线，无需用户重复填写。
 */
export function findInheritedWorldRelationForNpc(
  npcId: string,
  charactersById?: Map<string, Character>,
): { relatedCharacterId: string; relationLabel: string; worldId: string } | null {
  const group = getCharacterWorldGroup(npcId);
  if (!group || !group.relations.length) return null;

  const isMainCandidate = (targetId: string): boolean => {
    if (targetId.startsWith("__")) return false;
    const target = charactersById?.get(targetId);
    if (!target) return true;
    if (target.npcConfig?.enabled) return false;
    if (isTaggedNpcCharacter(target)) return false;
    return true;
  };

  // 优先匹配 from = npcId（在 npc-generator 中：from=配角, to=目标角色, label="助理/同事/妹妹"）
  const outgoing = group.relations.filter(r => r.fromCharacterId === npcId && isMainCandidate(r.toCharacterId));
  if (outgoing.length > 0) {
    // 优先选开启了生活系统的关联主角色
    const preferred = outgoing.find(r => loadCharacterLifeState(r.toCharacterId).enabled) ?? outgoing[0];
    return {
      relatedCharacterId: preferred.toCharacterId,
      relationLabel: preferred.label,
      worldId: group.id,
    };
  }

  // 兜底匹配反向连线（to = npcId）
  const incoming = group.relations.filter(r => r.toCharacterId === npcId && isMainCandidate(r.fromCharacterId));
  if (incoming.length > 0) {
    const preferred = incoming.find(r => loadCharacterLifeState(r.fromCharacterId).enabled) ?? incoming[0];
    return {
      relatedCharacterId: preferred.fromCharacterId,
      relationLabel: preferred.label,
      worldId: group.id,
    };
  }

  return null;
}

/**
 * 合并「角色 APP 原生配角标签 + 关系连线」与「用户手动覆盖的 npcConfig」：
 * - 若显式设置了 npcConfig.enabled === false，尊重关闭；
 * - 否则只要打了配角/NPC 标签或开启了 npcConfig.enabled，自动继承关系连线并推断跟随规则。
 */
export function resolveEffectiveNpcConfig(
  char: Character,
  charactersById?: Map<string, Character>,
): (CharacterNpcConfig & { inheritedFromWorld?: boolean }) | null {
  if (char.npcConfig && char.npcConfig.enabled === false) {
    return null;
  }
  const taggedNpc = isTaggedNpcCharacter(char);
  const explicit = char.npcConfig;
  if (!explicit?.enabled && !taggedNpc) {
    return null;
  }

  const inherited = findInheritedWorldRelationForNpc(char.id, charactersById);
  const relationToChar = explicit?.relationToChar?.trim() || inherited?.relationLabel || undefined;
  const relatedCharacterId = explicit?.relatedCharacterId?.trim() || inherited?.relatedCharacterId || undefined;
  const inferred = inferNpcBehaviorFromRelationLabel(relationToChar);

  const npcKind: CharacterNpcKind = explicit?.enabled
    ? explicit.npcKind
    : inferred.npcKind;
  const followRule: CharacterNpcFollowRule = explicit?.enabled && explicit.followRule && explicit.followRule !== "none"
    ? explicit.followRule
    : (npcKind === "major" ? inferred.followRule : "none");

  return {
    enabled: true,
    npcKind,
    relatedCharacterId,
    relationToChar,
    followRule,
    defaultLocationNodeId: explicit?.defaultLocationNodeId,
    defaultLocationName: explicit?.defaultLocationName,
    businessHours: explicit?.businessHours ?? (npcKind === "fixed" ? { start: "09:00", end: "21:00" } : undefined),
    canTriggerStory: explicit?.canTriggerStory !== false,
    inheritedFromWorld: !explicit?.enabled && taggedNpc,
  };
}

/**
 * 严格世界与地图归属过滤：
 * 不同世界的角色除非明确绑定到当前地图，否则绝不可以出现在同一张地图上。
 */
export function filterCharactersForAtlas(
  atlas: FacingAtlas,
  characters: Character[],
): Character[] {
  const residentSet = new Set(mapResidentIds(atlas));
  const worldGroup = loadCharacterWorldGroups().find(g => g.id === atlas.worldId);
  const worldMemberSet = worldGroup ? new Set(worldGroup.memberIds) : null;
  const charactersById = new Map(characters.map(c => [c.id, c]));

  return characters.filter(char => {
    // 1. 若该角色已明确绑定在其他世界的地图，绝对排除
    const charResidenceWorldId = mapCharacterResidence(char.id);
    if (charResidenceWorldId && charResidenceWorldId !== atlas.worldId) {
      return false;
    }

    // 2. 直接在当前地图居民名单内的角色，允许出现
    if (residentSet.has(char.id)) {
      return true;
    }

    // 3. 配角 / NPC：必须在当前世界内，且要么是默认地点设在当前地图的固定 NPC，要么关联了当前地图居民
    const effectiveNpc = resolveEffectiveNpcConfig(char, charactersById);
    if (effectiveNpc) {
      // 若存在世界组定义且该 NPC 不属于当前世界组，严禁跨世界出现
      if (worldMemberSet && !worldMemberSet.has(char.id)) {
        return false;
      }
      if (effectiveNpc.npcKind === "fixed") {
        // 固定 NPC 若绑定了其他 atlas 的节点则排除，绑定当前 atlas 或同世界则允许
        if (effectiveNpc.defaultLocationNodeId?.startsWith("map:")) {
          const nodeAtlasId = effectiveNpc.defaultLocationNodeId.split(":")[1];
          return nodeAtlasId === atlas.id;
        }
        return worldMemberSet ? worldMemberSet.has(char.id) : residentSet.size === 0;
      }
      if (effectiveNpc.relatedCharacterId) {
        if (residentSet.size > 0) {
          return residentSet.has(effectiveNpc.relatedCharacterId);
        }
        return worldMemberSet ? worldMemberSet.has(effectiveNpc.relatedCharacterId) : true;
      }
      return worldMemberSet ? worldMemberSet.has(char.id) : false;
    }

    // 4. 普通角色：严格要求在当前地图的居民集合（mapResidentIds）中；只有当该地图未配置任何居民时才回退同世界组
    if (residentSet.size > 0) {
      return false;
    }
    return worldMemberSet ? worldMemberSet.has(char.id) : false;
  });
}

function deriveMajorNpcEntity(params: {
  npc: Character;
  cfg: CharacterNpcConfig;
  atlas: FacingAtlas;
  page: FacingMapPage;
  charactersById: Map<string, Character>;
  now: Date;
  recordMemory: boolean;
}): MapPresenceEntity | null {
  const { npc, cfg, atlas, page, charactersById, now, recordMemory } = params;
  const relatedChar = cfg.relatedCharacterId ? charactersById.get(cfg.relatedCharacterId) : undefined;
  const rule: CharacterNpcFollowRule = cfg.followRule || "none";
  const defaultPlace = findPlaceByNodeIdOrName(atlas, page, cfg.defaultLocationNodeId, cfg.defaultLocationName);
  const avatar = getCachedAvatarThumb(npc.id, resolveWorldAvatarSource(npc));

  // 若配置了营业/活动时段且当前不在时段内，则休息隐身（on_call 除外）
  if (cfg.businessHours && rule !== "on_call" && !isWithinBusinessHours(cfg.businessHours, now)) {
    return null;
  }

  let resolvedPlace: MapPlace | undefined = defaultPlace;
  let resolvedPoint: MapPoint | undefined = defaultPlace ? { x: defaultPlace.x, y: defaultPlace.y } : undefined;
  let activity = cfg.relationToChar ? `${cfg.relationToChar}日常值守` : "日常活动";
  let isMoving = false;
  let moveProgress: number | undefined;
  let moveRoute: MapPoint[] | undefined;
  let roadName = "";
  let linkedToCharEvent = false;

  if (relatedChar) {
    const charDerived = deriveCharacterLocationFromSchedule(relatedChar.id, now);
    const charPlace = findPlaceByNodeIdOrName(atlas, page, charDerived.nodeId, charDerived.nodeName);
    const charFromPlace = charDerived.fromNodeId || charDerived.fromNodeName
      ? findPlaceByNodeIdOrName(atlas, page, charDerived.fromNodeId, charDerived.fromNodeName)
      : undefined;
    const charToPlace = charDerived.toNodeId || charDerived.toNodeName
      ? findPlaceByNodeIdOrName(atlas, page, charDerived.toNodeId, charDerived.toNodeName)
      : charPlace;
    const charHome = findHomePlaceForCharacter(atlas, page, relatedChar.id);

    if (rule === "home") {
      resolvedPlace = charHome ?? defaultPlace;
      resolvedPoint = resolvedPlace ? { x: resolvedPlace.x, y: resolvedPlace.y } : undefined;
      if (charDerived.activityState === "home" || (charPlace && charHome && charPlace.id === charHome.id)) {
        activity = `在家照料${relatedChar.name}（${charDerived.activity || "居家"}）`;
        linkedToCharEvent = true;
      } else {
        activity = `守候在${relatedChar.name}的住处`;
      }
    } else if (rule === "work") {
      const charIsWorking = charDerived.activityState === "working" || charPlace?.category === "work";
      if (charIsWorking && charPlace) {
        resolvedPlace = charPlace;
        resolvedPoint = { x: charPlace.x, y: charPlace.y };
        activity = `陪同${relatedChar.name}${charDerived.activity ? `：${charDerived.activity}` : "处理工作"}`;
        linkedToCharEvent = true;
      } else {
        resolvedPlace = defaultPlace ?? findWorkPlaceFallback(page);
        resolvedPoint = resolvedPlace ? { x: resolvedPlace.x, y: resolvedPlace.y } : undefined;
        activity = resolvedPlace ? `在${resolvedPlace.name}待命` : "休息中";
      }
    } else if (rule === "on_call") {
      if (charDerived.status === "moving" && charFromPlace && charToPlace) {
        const road = findConnectingRoadForPoints(page, charFromPlace, charToPlace);
        const progress = typeof charDerived.progress === "number" ? charDerived.progress : 0.5;
        resolvedPoint = routePoint(road.polyline, progress);
        resolvedPlace = charToPlace;
        isMoving = true;
        moveProgress = progress;
        moveRoute = road.polyline;
        roadName = road.roadName;
        activity = `接送${relatedChar.name}前往${charToPlace.name}`;
        linkedToCharEvent = true;
      } else if (charPlace) {
        resolvedPlace = charPlace;
        resolvedPoint = { x: charPlace.x, y: charPlace.y };
        activity = charDerived.activityState === "home"
          ? `在${charPlace.name}待命`
          : `在${charPlace.name}外等候${relatedChar.name}`;
        linkedToCharEvent = charDerived.activityState !== "home";
      } else if (charHome || defaultPlace) {
        resolvedPlace = charHome ?? defaultPlace;
        resolvedPoint = resolvedPlace ? { x: resolvedPlace.x, y: resolvedPlace.y } : undefined;
        activity = `待命接送${relatedChar.name}`;
      }
    } else if (rule === "companion") {
      const companions = charDerived.block?.companions ?? [];
      const isWithChar = companions.some(c => {
        const ck = normalizeKey(c);
        return ck && (ck === normalizeKey(npc.name) || ck === normalizeKey(npc.id));
      });
      if (isWithChar) {
        if (charDerived.status === "moving" && charFromPlace && charToPlace) {
          const road = findConnectingRoadForPoints(page, charFromPlace, charToPlace);
          const progress = typeof charDerived.progress === "number" ? charDerived.progress : 0.5;
          resolvedPoint = routePoint(road.polyline, progress);
          resolvedPlace = charToPlace;
          isMoving = true;
          moveProgress = progress;
          moveRoute = road.polyline;
          roadName = road.roadName;
          activity = `与${relatedChar.name}同行前往${charToPlace.name}`;
          linkedToCharEvent = true;
        } else if (charPlace) {
          resolvedPlace = charPlace;
          resolvedPoint = { x: charPlace.x, y: charPlace.y };
          activity = `与${relatedChar.name}一起${charDerived.activity || "活动"}`;
          linkedToCharEvent = true;
        }
      } else if (defaultPlace) {
        resolvedPlace = defaultPlace;
        resolvedPoint = { x: defaultPlace.x, y: defaultPlace.y };
        activity = `在${defaultPlace.name}`;
      } else {
        return null;
      }
    }

    // 与关联 char 发生真实联动时，将精简轨迹写入该 NPC 的循环槽位长期记忆（极小体积、零 AI 调用）
    if (recordMemory && linkedToCharEvent) {
      recordNpcLinkageMemory({
        npcId: npc.id,
        npcName: npc.name,
        relatedCharacterId: relatedChar.id,
        relatedCharacterName: relatedChar.name,
        relationToChar: cfg.relationToChar,
        locationName: isMoving ? (roadName || resolvedPlace?.name) : resolvedPlace?.name,
        activity,
        now,
      });
    }
  }

  if (!resolvedPoint) return null;

  return {
    id: npc.id,
    kind: "major_npc",
    name: npc.name,
    avatar,
    point: resolvedPoint,
    placeId: resolvedPlace?.id,
    placeName: isMoving ? (roadName || undefined) : resolvedPlace?.name,
    activity,
    activityState: isMoving ? "moving" : "out",
    isMoving,
    moveProgress,
    moveRoute,
    roadName: roadName || undefined,
    relatedCharacterId: relatedChar?.id,
    relatedCharacterName: relatedChar?.name,
    relationToChar: cfg.relationToChar,
    followRule: rule,
    businessHours: cfg.businessHours,
    canTriggerStory: cfg.canTriggerStory,
    priorityScore: isMoving ? 65 : 50,
  };
}

/**
 * 阶段 B 核心：仅在地图页打开时调用，由「日程 + 当前时间 + NPC 本地规则」实时派生当前页可见的所有头像与聚合簇。
 * 位置永不单独存储；离开地图页即停止调用。
 */
export function deriveMapPresenceSnapshot(params: {
  atlas: FacingAtlas;
  page: FacingMapPage;
  characters: Character[];
  now?: Date;
  focusCharacterIds?: string[];
  /** 是否将主要 NPC 的联动事件写入精简循环记忆（默认 true） */
  recordNpcMemory?: boolean;
  /** 是否在结果 singles/clusters 中展示 NPC 标记（默认 true；allEntities 始终包含用于统计与偶遇检测） */
  showNpcs?: boolean;
}): DerivedMapPresenceResult {
  const now = params.now ?? new Date();
  const settings = loadWorldScheduleSettings();
  const focusSet = new Set(params.focusCharacterIds ?? []);
  const showNpcs = params.showNpcs !== false;
  // 严格按当前地图居民与所属世界过滤，不同世界的角色绝不混入同一张地图
  const scopedCharacters = filterCharactersForAtlas(params.atlas, params.characters);
  const charactersById = new Map(scopedCharacters.map(c => [c.id, c]));
  const allEntities: MapPresenceEntity[] = [];
  let hiddenByVisibilityCount = 0;

  for (const char of scopedCharacters) {
    // 统一套用「角色 APP 配角标签 + 关系连线」及用户可选覆写的 npcConfig
    const npcCfg = resolveEffectiveNpcConfig(char, charactersById);

    // A) 固定 NPC：地点固定 + 营业时间判定（本地规则，零调用）
    if (npcCfg?.enabled && npcCfg.npcKind === "fixed") {
      if (!isWithinBusinessHours(npcCfg.businessHours, now)) continue;
      const place = findPlaceByNodeIdOrName(params.atlas, params.page, npcCfg.defaultLocationNodeId, npcCfg.defaultLocationName)
        ?? findFallbackPlaceForFixedNpc(char, npcCfg, params.page);
      if (!place) continue;
      allEntities.push({
        id: char.id,
        kind: "fixed_npc",
        name: char.name,
        avatar: getCachedAvatarThumb(char.id, resolveWorldAvatarSource(char)),
        point: { x: place.x, y: place.y },
        placeId: place.id,
        placeName: place.name,
        activity: npcCfg.businessHours
          ? `在${place.name}营业中（${npcCfg.businessHours.start}-${npcCfg.businessHours.end}）`
          : `驻守在${place.name}`,
        activityState: "working",
        isMoving: false,
        relationToChar: npcCfg.relationToChar,
        businessHours: npcCfg.businessHours,
        canTriggerStory: npcCfg.canTriggerStory !== false,
        priorityScore: npcCfg.canTriggerStory !== false ? 45 : 35,
      });
      continue;
    }

    // B) 主要 NPC：读关联 char 的日程派生位置（零调用）
    if (npcCfg?.enabled && npcCfg.npcKind === "major") {
      const entity = deriveMajorNpcEntity({
        npc: char,
        cfg: npcCfg,
        atlas: params.atlas,
        page: params.page,
        charactersById,
        now,
        recordMemory: params.recordNpcMemory !== false,
      });
      if (entity) allEntities.push(entity);
      continue;
    }

    // C) 普通角色：只有开启生活系统的角色才上地图，未开启的按普通 NPC 处理不上地图
    const life = loadCharacterLifeState(char.id);
    if (!life.enabled) continue;

    if (!isCharacterLocationShared(char.id, settings)) {
      hiddenByVisibilityCount += 1;
      continue;
    }

    const derived = deriveCharacterLocationFromSchedule(char.id, now);
    const avatar = getCachedAvatarThumb(char.id, resolveWorldAvatarSource(char));

    if (derived.status === "moving") {
      const fromPlace = findPlaceByNodeIdOrName(params.atlas, params.page, derived.fromNodeId, derived.fromNodeName);
      const toPlace = findPlaceByNodeIdOrName(params.atlas, params.page, derived.toNodeId || derived.nodeId, derived.toNodeName || derived.nodeName);
      if (!fromPlace && !toPlace) continue;
      const startPt = fromPlace ?? toPlace!;
      const endPt = toPlace ?? fromPlace!;
      const road = findConnectingRoadForPoints(params.page, startPt, endPt);
      const progress = typeof derived.progress === "number" ? derived.progress : 0.5;
      const point = routePoint(road.polyline, progress);
      allEntities.push({
        id: char.id,
        kind: "character",
        name: char.name,
        avatar,
        point,
        placeId: toPlace?.id,
        // 严格规则：无道路名时不写假路程地点
        placeName: road.roadName || undefined,
        activity: derived.activity || (toPlace ? `前往${toPlace.name}` : "移动中"),
        activityState: "moving",
        isMoving: true,
        moveProgress: progress,
        moveRoute: road.polyline,
        roadName: road.roadName || undefined,
        fromPlaceName: fromPlace?.name,
        toPlaceName: toPlace?.name,
        priorityScore: focusSet.has(char.id) ? 100 : 85,
      });
      continue;
    }

    if (derived.status === "staying") {
      const place = findPlaceByNodeIdOrName(params.atlas, params.page, derived.nodeId, derived.nodeName)
        ?? findHomePlaceForCharacter(params.atlas, params.page, char.id);
      if (!place) continue;
      allEntities.push({
        id: char.id,
        kind: "character",
        name: char.name,
        avatar,
        point: { x: place.x, y: place.y },
        placeId: place.id,
        placeName: place.name,
        activity: derived.activity || `在${place.name}`,
        activityState: derived.activityState,
        isMoving: false,
        priorityScore: focusSet.has(char.id) ? 95 : 75,
      });
    }
  }

  // ── 同屏数量上限控制与同地点聚合 ──
  const maxVisible = Math.max(2, settings.mapMaxVisibleAvatars || 8);
  const sorted = [...allEntities].sort((a, b) => b.priorityScore - a.priorityScore || a.name.localeCompare(b.name));
  const npcCount = sorted.filter(e => e.kind !== "character").length;
  const displayPool = showNpcs ? sorted : sorted.filter(e => e.kind === "character");

  // 如果总数未超过上限且无同地点过度拥挤（单点 <= 3 人），全部独立展示
  const byPlace = new Map<string, MapPresenceEntity[]>();
  const movingOnes: MapPresenceEntity[] = [];
  for (const entity of displayPool) {
    if (entity.isMoving || !entity.placeId) {
      movingOnes.push(entity);
    } else {
      const bucket = byPlace.get(entity.placeId) ?? [];
      bucket.push(entity);
      byPlace.set(entity.placeId, bucket);
    }
  }

  const singles: MapPresenceEntity[] = [];
  const clusters: MapPresenceCluster[] = [];
  const needGlobalCompaction = displayPool.length > maxVisible;

  // 优先展示移动中头像（上限内）
  for (const m of movingOnes) {
    if (singles.length < maxVisible) {
      singles.push(m);
    }
  }

  // 再处理各地点停留实体：超出上限或单点 >= 3 人时聚合为 Cluster
  const placeGroups = Array.from(byPlace.entries()).sort((a, b) => b[1][0].priorityScore - a[1][0].priorityScore);
  for (const [placeId, members] of placeGroups) {
    const usedSlots = singles.length + clusters.length;
    if (usedSlots >= maxVisible) {
      // 超出同屏上限时，如已有簇则忽略次要低优点，或并入最后一个同区域簇；这里按关注优先截断以严守同屏上限
      break;
    }
    const remainingSlots = maxVisible - usedSlots;
    const shouldCluster = members.length > 2 || (needGlobalCompaction && members.length > 1) || members.length > remainingSlots;
    if (shouldCluster && members.length > 1) {
      clusters.push({
        id: `cluster:${placeId}`,
        point: members[0].point,
        placeId,
        placeName: members[0].placeName,
        members,
      });
    } else {
      for (const member of members) {
        if (singles.length + clusters.length >= maxVisible) break;
        singles.push(member);
      }
    }
  }

  return {
    singles,
    clusters,
    allEntities: sorted,
    hiddenByVisibilityCount,
    npcCount,
    computedAt: now.toISOString(),
  };
}

/** 供角色设定页下拉选择可用的面对面地图地点节点列表 */
export function listAllFacingMapPlaceChoices(): Array<{ nodeId: string; label: string; placeName: string; atlasName: string }> {
  if (typeof window === "undefined") return [];
  const choices: Array<{ nodeId: string; label: string; placeName: string; atlasName: string }> = [];
  const seen = new Set<string>();
  for (const atlas of loadAllFacingAtlases()) {
    const rootPage = atlas.pages[0];
    if (!rootPage) continue;
    for (const place of rootPage.places) {
      const nodeId = `map:${atlas.id}:${place.id}`;
      if (seen.has(nodeId)) continue;
      seen.add(nodeId);
      choices.push({
        nodeId,
        placeName: place.name,
        atlasName: atlas.name,
        label: `${place.name}（${atlas.name}）`,
      });
    }
  }
  return choices;
}
