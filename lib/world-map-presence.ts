import type { Character, CharacterNpcConfig, CharacterNpcFollowRule } from "./character-types";
import { timeToMinutes } from "./calendar-utils";
import {
  loadAllFacingAtlases,
  loadFacingAtlas,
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
}): DerivedMapPresenceResult {
  const now = params.now ?? new Date();
  const settings = loadWorldScheduleSettings();
  const focusSet = new Set(params.focusCharacterIds ?? []);
  const charactersById = new Map(params.characters.map(c => [c.id, c]));
  const allEntities: MapPresenceEntity[] = [];
  let hiddenByVisibilityCount = 0;

  for (const char of params.characters) {
    const npcCfg = char.npcConfig;

    // A) 固定 NPC：地点固定 + 营业时间判定（本地规则，零调用）
    if (npcCfg?.enabled && npcCfg.npcKind === "fixed") {
      if (!isWithinBusinessHours(npcCfg.businessHours, now)) continue;
      const place = findPlaceByNodeIdOrName(params.atlas, params.page, npcCfg.defaultLocationNodeId, npcCfg.defaultLocationName);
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
          ? `营业中（${npcCfg.businessHours.start}-${npcCfg.businessHours.end}）`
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

  // 如果总数未超过上限且无同地点过度拥挤（单点 <= 3 人），全部独立展示
  const byPlace = new Map<string, MapPresenceEntity[]>();
  const movingOnes: MapPresenceEntity[] = [];
  for (const entity of sorted) {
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
  const needGlobalCompaction = sorted.length > maxVisible;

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
