import { jsonrepair } from "jsonrepair";
import { mapResidentIds } from "./facing-map-storage";
import { throwIfAborted } from "./abort-utils";
import type { Character } from "./character-types";
import { loadCharacters } from "./character-storage";
import { getCharacterWorldGroup, loadCharacterWorldGroups } from "./character-world-storage";
import { buildChatPromptMessages, sendLLMRequestPreferStream } from "./chat-engine";
import { createOrGetSession, loadChatMessages, pushChatMessage } from "./chat-storage";
import { generateImageFromConfiguredApi, resolveConfiguredImageGenerationSettings } from "./image-generation-service";
import { loadMemoryConfig } from "./memory-storage";
import { retrieveCoreMemoriesForPrompt, retrieveMemoriesForPrompt } from "./memory-service";
import { formatCoreMemories, formatLongTermMemories } from "./memory-injector";
import { loadApiConfigs, loadBindingConfig, loadUserIdentities, loadWorldBooks, resolveUserIdentity, resolveBinding } from "./settings-storage";
import { loadNativeTimelineAsync, prepareShortTermContext } from "./short-term-assembler";
import { cleanStreamText } from "./stream-preview";
import { isNovelAiResolution } from "./novelai-image-config";
import { getThemeAssetDataUrl } from "./theme-storage";
import { facingId } from "./facing-storage";
import { ensurePlacesHaveValidCoordinates, loadFacingAtlas, loadMapPreferences, mapPlace, mapPlacePath, parseScaleHintMeters, updateFacingAtlas,
  type FacingAtlas, type FacingMapPage, type MapInvitation, type MapPlace, type MapPlaceCategory, type MapPoint, type MapPreferences, type MapSnapshot, type MapTile,
  type MapVectorLayer, type MapVectorRoad, type MapVectorRoadKind, type MapVectorZone, type MapVectorZoneKind } from "./facing-map-storage";
import type { LLMMessage } from "./llm-prompt-assembler";
import type { ApiConfig } from "./settings-types";

export type MapPlan = {
  description: string;
  places: MapPlace[];
  vectorLayer?: MapVectorLayer;
  country?: string;
  city?: string;
  scaleMetersPer1000?: number;
};
export type MapExtension = { tile?: MapTile; direction: "right" | "left" | "top" | "bottom" };

const PLACE_CATEGORIES = new Set<MapPlaceCategory>([
  "home", "work", "food", "shop", "transit", "park", "culture", "hotel", "landmark", "room", "other",
]);
const ZONE_KINDS = new Set<MapVectorZoneKind>([
  "district", "park", "water", "commercial", "residential", "campus", "building", "room", "corridor",
]);
const ROAD_KINDS = new Set<MapVectorRoadKind>([
  "highway", "avenue", "street", "metro", "river", "corridor",
]);

/** 解析面对面地图专属文字 API：优先面对面内部独立设置，未单独设置时再回退面对面/聊天默认绑定。 */
export function resolveFacingMapTextApi(characterId?: string): ApiConfig | undefined {
  const configs = loadApiConfigs();
  const prefs = loadMapPreferences();
  if (prefs.textApiConfigId) {
    const dedicated = configs.find(item => item.id === prefs.textApiConfigId);
    if (dedicated) return dedicated;
  }
  const bindings = loadBindingConfig();
  if (characterId) {
    const facingSlot = resolveBinding(bindings, characterId, "facing");
    const facingApi = configs.find(item => item.id === facingSlot.apiConfigId);
    if (facingApi) return facingApi;
    const chatSlot = resolveBinding(bindings, characterId, "chat");
    const chatApi = configs.find(item => item.id === chatSlot.apiConfigId);
    if (chatApi) return chatApi;
  }
  return configs.find(item => item.apiKey?.trim() || item.baseUrl?.trim()) ?? configs[0];
}

/** 判断面对面是否已配置可用生图 API（未配置时自动引导走纯文本矢量地图模式）。 */
export function hasFacingImageApiConfigured(characterId?: string): boolean {
  try {
    const configured = resolveConfiguredImageGenerationSettings(characterId, "facing");
    if (!configured.enabled) return false;
    if (configured.provider === "novelai") {
      return Boolean(configured.novelai?.apiKey?.trim());
    }
    const active = configured.openaiPresets?.find(p => p.id === configured.activeOpenAiPresetId) ?? configured.openaiPresets?.[0];
    return Boolean((active?.apiKey || configured.apiKey || "").trim() && (active?.baseUrl || configured.baseUrl || "").trim());
  } catch {
    return false;
  }
}
export type MapGenerationSources = { atlas: FacingAtlas; characters: Character[]; worldBookIds?: string[]; referenceCharacterIds?:string[]; includeUser?:boolean; memory?:Awaited<ReturnType<typeof characterMemory>>[] };
export function mapGenerationSources(sources?: MapGenerationSources) {
  if (!sources) return undefined;
  return { 居住规则: "本世界只有以下已选择的生活角色，不从世界书或历史方案中额外添加具名居民。",
    生活角色: sources.characters.filter(item => mapResidentIds(sources.atlas).includes(item.id)).map(({ id, name, persona }) => ({ id, name, persona: persona?.slice(0, 1600) })),
    参考角色记忆: sources.memory,
    用户资料: sources.includeUser ? resolveUserIdentity(sources.atlas.characterIds[0],"facing") : undefined,
    参考世界书: loadWorldBooks().filter(book => (sources.worldBookIds ?? sources.atlas.worldBookIds).includes(book.id)).map(book => ({ name: book.name, 内容: book.entries.filter(entry => !entry.disable).map(entry => entry.content).join("\n").slice(0, 6000) })) };
}
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function text(value: unknown) { return typeof value === "string" ? value.trim() : ""; }
function coordinate(value: unknown) { return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(1000, value)) : 500; }

function normalizePlaceCategory(value: unknown, isInterior = false): MapPlaceCategory {
  const raw = text(value).toLowerCase() as MapPlaceCategory;
  if (PLACE_CATEGORIES.has(raw)) return raw;
  return isInterior ? "room" : "other";
}

function parseVectorLayer(rawLayer: unknown, isInterior: boolean, fallbackRegion?: string): MapVectorLayer | undefined {
  if (!rawLayer || typeof rawLayer !== "object" || Array.isArray(rawLayer)) return undefined;
  const obj = rawLayer as Record<string, unknown>;
  const rawZones = Array.isArray(obj.zones) ? obj.zones : [];
  const rawRoads = Array.isArray(obj.roads) ? obj.roads : [];
  const zones: MapVectorZone[] = rawZones.map(object).filter(z => text(z.name)).slice(0, 24).map(z => {
    const kind = ZONE_KINDS.has(text(z.kind) as MapVectorZoneKind)
      ? (text(z.kind) as MapVectorZoneKind)
      : (isInterior ? "room" : "district");
    const x = coordinate(z.x);
    const y = coordinate(z.y);
    const width = typeof z.width === "number" && Number.isFinite(z.width) ? Math.max(60, Math.min(1000 - x, z.width)) : 220;
    const height = typeof z.height === "number" && Number.isFinite(z.height) ? Math.max(50, Math.min(1000 - y, z.height)) : 160;
    return { id: facingId(), name: text(z.name).slice(0, 32), kind, x, y, width, height };
  });
  const roads: MapVectorRoad[] = rawRoads.map(object).slice(0, 20).flatMap(r => {
    const pts = Array.isArray(r.points)
      ? r.points.map(object).filter(p => typeof p.x === "number" && typeof p.y === "number").map(p => ({ x: coordinate(p.x), y: coordinate(p.y) }))
      : [];
    if (pts.length < 2) return [];
    const kind = ROAD_KINDS.has(text(r.kind) as MapVectorRoadKind)
      ? (text(r.kind) as MapVectorRoadKind)
      : (isInterior ? "corridor" : "avenue");
    return [{ id: facingId(), name: text(r.name).slice(0, 32) || undefined, kind, points: pts }];
  });
  if (!zones.length && !roads.length) return undefined;
  return {
    style: obj.style === "interior" || isInterior ? "interior" : "city",
    regionLabel: text(obj.regionLabel).slice(0, 48) || fallbackRegion,
    scaleHint: text(obj.scaleHint).slice(0, 24) || (isInterior ? "室内约 20 m" : "约 2 km"),
    zones,
    roads,
  };
}

export function parseMapPlan(raw: string, options?: { isInterior?: boolean; fallbackRegion?: string }): MapPlan {
  const data = object(JSON.parse(jsonrepair(raw.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ""))));
  const placesRaw = Array.isArray(data.places) ? data.places : [];
  const isInterior = Boolean(options?.isInterior);
  const vectorLayer = parseVectorLayer(data.vectorLayer, isInterior, options?.fallbackRegion);
  const parsedPlaces: MapPlace[] = placesRaw.map(object).filter(place => text(place.name)).map(place => ({
    id: facingId(),
    name: text(place.name).slice(0, 80),
    description: text(place.description),
    x: typeof place.x === "number" && Number.isFinite(place.x) ? coordinate(place.x) : Number.NaN,
    y: typeof place.y === "number" && Number.isFinite(place.y) ? coordinate(place.y) : Number.NaN,
    category: normalizePlaceCategory(place.category, isInterior),
    ...(text(place.address) ? { address: text(place.address).slice(0, 80) } : {}),
    ...(text(place.district) ? { district: text(place.district).slice(0, 40) } : {}),
    ...(text(place.country) ? { country: text(place.country).slice(0, 40) } : {}),
    ...(text(place.city) ? { city: text(place.city).slice(0, 40) } : {}),
    source: "ai",
  }));
  const places = ensurePlacesHaveValidCoordinates(parsedPlaces, vectorLayer);
  const description = text(data.description) || (places.length ? `包含 ${places.map(p => p.name).join("、")} 的地图布局。` : "");
  if (!description) throw new Error("地图方案缺少画面描述，请编辑后重试。");
  const rawScale = typeof data.scaleMetersPer1000 === "number" && Number.isFinite(data.scaleMetersPer1000) && data.scaleMetersPer1000 > 0
    ? Math.round(data.scaleMetersPer1000)
    : parseScaleHintMeters(vectorLayer?.scaleHint, isInterior);
  return {
    description,
    places,
    scaleMetersPer1000: rawScale,
    ...(vectorLayer ? { vectorLayer } : {}),
    ...(text(data.country) ? { country: text(data.country).slice(0, 40) } : {}),
    ...(text(data.city) ? { city: text(data.city).slice(0, 40) } : {}),
  };
}

async function request(lead: Character, instructions: string, content: string | LLMMessage["content"], signal: AbortSignal, vision = false) {
  const api = resolveFacingMapTextApi(lead.id);
  if (!api) throw new Error("请先在面对面「地图设置」中选择地图生成文字 API（或在设置 → API 设置中添加）。");
  if (vision && !api.enableImageRecognition) throw new Error("请先在对应文字 API 设置中开启识图。");
  const raw = await sendLLMRequestPreferStream(api, null, [{ role: "system", content: instructions }, { role: "user", content }], [],
    { characterName: lead.name }, { appId: "facing_map", signal, skipOutputRegex: true });
  throwIfAborted(signal);
  return cleanStreamText(raw, { stripXmlTags: ["think", "thinking", "analysis", "reasoning"] }).replace(/^```(?:json)?\s*|\s*```$/gi, "").trim();
}

export async function planFacingMap(lead: Character, atlas: FacingAtlas, page: FacingMapPage, characters: Character[],
  requirement: string, preferences: MapPreferences, signal: AbortSignal, extension?: MapExtension, sources?: MapGenerationSources): Promise<MapPlan> {
  const books = loadWorldBooks().filter(book => (sources?.worldBookIds ?? atlas.worldBookIds).includes(book.id));
  const realWorld = preferences.realWorldGeography !== false;
  const isInterior = Boolean(page.parentPlaceId);
  const input = {
    参考资料: mapGenerationSources(sources),
    世界: loadCharacterWorldGroups().find(group => group.id === atlas.worldId)?.description,
    地图: page.name,
    国家城市: [atlas.country, atlas.city].filter(Boolean).join(" · ") || undefined,
    上级地点: page.parentPlaceId ? mapPlacePath(atlas, page.parentPlaceId) : undefined,
    已有地点: page.places, 扩展方向: extension?.direction,
    用户要求: requirement, 画面描述额外提示词: preferences.descriptionPrompt,
    宽高: [preferences.width, preferences.height],
    角色: characters.filter(character => mapResidentIds(atlas).includes(character.id)).map(({ id, name, persona }) => ({ id, name, persona })),
    居住规则: "本世界只有这些生活角色，不因参考世界书中的其他角色增添居民。",
    世界书: books.map(book => ({ name: book.name, entries: book.entries.filter(entry => !entry.disable).map(entry => entry.content) })),
  };
  const raw = await request(lead, [
    "根据用户选中的世界书、角色与要求，规划一张可交互地图（同时支持纯文本现代矢量地图视图和生图底图）。只返回 JSON。",
    realWorld
      ? (isInterior
        ? "【现实结构原则】严格参考现实中同类或该真实地点的建筑结构与动线来规划内部房间/功能区（如入口、大堂、核心区域、休息区、露台/二楼等），保持真实可信。"
        : "【现实地理原则】严格依据现实世界中的真实地理方位（北上南下、西左东右）、真实行政区/街区、真实水系公园、真实主干道/地铁线和真实代表性地标来规划坐标与布局。")
      : "",
    "description 是完整地图布局与视觉描述；places 是可点击交互地点列表；vectorLayer 是现代地图App风格的纯文本矢量底图（包含 zones 区域/房间色块 和 roads 道路/河流/走廊折线）。",
    isInterior
      ? "这是一个地点的内部平面图，规划 4~9 个内部房间、设施或楼层区域，vectorLayer.style 填 \"interior\"，zones 的 kind 用 room/corridor/building，roads 用 corridor。"
      : "这是一个城市/区域级活动地图，依据现实地理与人物设定组织 8~16 个地点，vectorLayer.style 填 \"city\"，zones 的 kind 用 district/park/water/commercial/residential/campus，roads 用 highway/avenue/street/metro/river。",
    "【地点清单强一致规则】凡是在 description 中写到的每一个具名地点、地标、建筑、医院、学校、宅邸、公寓、商业街、酒吧、咖啡馆、巷弄、码头、公园等，都必须 100% 全部列入 places 数组中，严禁在 description 里提了很多地点而 places 只列少数几个！同时 vectorLayer 必须完整画出 description 中提到的河流/江河（river）、主干道/步行街/地铁线（highway/avenue/street/metro）以及各大功能片区（zones）。",
    extension ? "只规划新增的区域与新地点，在指定边缘延续现有道路、河流和地图视觉风格。" : "",
    "坐标统一归一化到 0~1000（左上 0,0，右下 1000,1000），每个地点都必须有合理且彼此不重叠的 (x, y) 坐标，并给出 scaleMetersPer1000（全图 1000 单位对应的现实米数，例如城市片区 6000~20000，室内平面 18~60）用于自动计算地点间距离。",
    '严格返回 JSON：{"country":"国家名(可选)","city":"城市名(可选)","scaleMetersPer1000":8000,"description":"完整地图布局与绘图描述","places":[{"name":"地点名","description":"简短介绍","category":"home|work|food|shop|transit|park|culture|hotel|landmark|room|other","district":"所属街区或楼层","address":"现实方位或细节","x":300,"y":450}],"vectorLayer":{"style":"city或interior","regionLabel":"地区或场所标题","scaleHint":"如 约2km 或 室内约20m","zones":[{"name":"区/公园/河/房间名","kind":"district|park|water|commercial|residential|campus|building|room|corridor","x":80,"y":80,"width":280,"height":220}],"roads":[{"name":"道路/地铁/走廊名","kind":"highway|avenue|street|metro|river|corridor","points":[{"x":50,"y":500},{"x":950,"y":480}]}]}}',
  ].filter(Boolean).join("\n"), JSON.stringify(input), signal);
  return parseMapPlan(raw, { isInterior, fallbackRegion: page.name });
}

/** 按现实建筑/场所结构，一键生成某个具体地点的内部平面地图方案（免生图即可直接使用）。 */
export async function generatePlaceInteriorPlan(
  lead: Character,
  atlas: FacingAtlas,
  parentPlace: MapPlace,
  preferences: MapPreferences,
  signal: AbortSignal,
): Promise<MapPlan> {
  const realWorld = preferences.realWorldGeography !== false;
  const input = {
    所属地图: atlas.name,
    国家城市: [atlas.country, atlas.city].filter(Boolean).join(" · ") || undefined,
    地点名称: parentPlace.name,
    地点类型: parentPlace.category,
    地点地址: parentPlace.address || parentPlace.district,
    地点介绍: parentPlace.description,
    额外提示词: preferences.descriptionPrompt || undefined,
    角色参考: { name: lead.name, persona: lead.persona?.slice(0, 800) },
  };
  const raw = await request(lead, [
    "你要为面对面互动地图中的某个具体地点，规划一张「内部平面地图」，供用户点击进入后在内部各个房间/区域漫游和见面。",
    realWorld
      ? "请依据现实世界中该地点（或同类真实场所）的真实建筑动线、楼层与功能分区来设计内部布局，使房间名称、相对位置和连接走廊贴近现实体验。"
      : "请结合地点介绍与角色设定设计合理的内部房间布局。",
    "规划 4~8 个可点击互动的内部节点（places），包含清晰的入口位置（放在底部或一侧）和内部核心区域；同时给出 vectorLayer（style 为 \"interior\"），用 zones 画出各房间/功能区矩形轮廓，用 roads（kind: \"corridor\"）画出主通道。",
    "所有坐标在 0~1000 之间，各节点分散清晰不重叠，并给出 scaleMetersPer1000（室内全图跨度米数，通常 15~60）。只返回合法 JSON：",
    '{"scaleMetersPer1000":28,"description":"内部平面布局描述","places":[{"name":"区域/房间名","description":"氛围与细节","category":"room","district":"如 1F/2F/室外露台","address":"方位说明","x":300,"y":450}],"vectorLayer":{"style":"interior","regionLabel":"场所名 · 内部平面","scaleHint":"约 28 m","zones":[{"name":"房间名","kind":"room","x":120,"y":120,"width":260,"height":200}],"roads":[{"name":"主通道","kind":"corridor","points":[{"x":500,"y":880},{"x":500,"y":200}]}]}}',
  ].join("\n"), JSON.stringify(input), signal);
  return parseMapPlan(raw, { isInterior: true, fallbackRegion: `${parentPlace.name} · 内部平面` });
}

/** 从已有的「地图画面描述」中，一键提取/补全全部具名地点坐标清单，并生成对应的街道/河流/片区矢量底图（保留已有地点不丢失）。 */
export async function extractPlacesAndVectorFromDescription(
  lead: Character,
  atlas: FacingAtlas,
  page: FacingMapPage,
  description: string,
  existingPlaces: MapPlace[],
  preferences: MapPreferences,
  signal: AbortSignal,
): Promise<MapPlan> {
  const isInterior = Boolean(page.parentPlaceId);
  const trimmedDesc = description.trim();
  if (!trimmedDesc) throw new Error("请先填写地图画面描述，再提取地点与街道。");
  const input = {
    地图名称: page.name,
    地图类型: isInterior ? "内部平面图" : "大地图/城市区域地图",
    国家城市: [atlas.country, atlas.city].filter(Boolean).join(" · ") || undefined,
    地图画面描述: trimmedDesc,
    已有地点清单: existingPlaces.map(p => ({ id: p.id, name: p.name, description: p.description, district: p.district, address: p.address, category: p.category, x: p.x, y: p.y })),
    已有矢量底图: page.vectorLayer,
  };
  const raw = await request(lead, [
    "你要仔细通读「地图画面描述」，执行两项核心任务，只返回合法 JSON：",
    "1. 【穷尽提取全部地点】把「地图画面描述」里提到的每一个具体地点、地标、建筑、医院、学校、宅邸、豪宅、巷弄、面摊、糖水铺、酒吧、步行街、码头、公园、商圈、房间等全部提取进 places 数组！同时必须保留「已有地点清单」里已有的地点及其合理位置，不要删掉原有地点，只需把描述中遗漏的所有地点全部补齐进来（通常 8~20 个）。",
    "2. 【完整生成街道与片区矢量底图】严格根据描述中的方位（如西岸/东岸、北端/南端、S形穿城江河、半山区、老城、CBD、步行街、主干道、地铁线或室内走廊房间），生成完整的 vectorLayer（zones 覆盖各大片区/公园/水系/商圈/住宅/校园或房间，roads 画出河流 river、主干道 highway/avenue、街道 street、地铁 metro 或室内走廊 corridor）。",
    "3. 【按描述方位合理分配坐标】所有坐标归一化到 80~920（北上南下、西左东右），严格对照描述里的相对方位放置（例如西岸在左 x≈180~440，东岸在右 x≈580~850，北端在上 y≈120~320，西南在左下 x≈180~400,y≈660~860），确保地点间分散不重叠。",
    "4. 给出真实的 scaleMetersPer1000（城市通常 6000~20000，室内 15~60）。",
    '严格返回 JSON：{"country":"可选","city":"可选","scaleMetersPer1000":10000,"description":"保留或微调后的完整地图描述","places":[{"name":"地点名","description":"结合描述写的地点介绍","category":"home|work|food|shop|transit|park|culture|hotel|landmark|room|other","district":"所属片区或楼层","address":"相对方位或细节","x":300,"y":450}],"vectorLayer":{"style":"city或interior","regionLabel":"地图标题","scaleHint":"约 3 km","zones":[{"name":"片区/公园/水系/房间名","kind":"district|park|water|commercial|residential|campus|building|room|corridor","x":80,"y":80,"width":280,"height":240}],"roads":[{"name":"江河/街道/主干道/地铁/走廊名","kind":"river|highway|avenue|street|metro|corridor","points":[{"x":50,"y":500},{"x":950,"y":480}]}]}}',
  ].join("\n"), JSON.stringify(input), signal);
  const parsed = parseMapPlan(raw, { isInterior, fallbackRegion: page.name });
  // 合并：确保已有地点保留原 id，不丢失任何用户已编辑的地点
  const merged: MapPlace[] = [];
  const usedKeys = new Set<string>();
  const keyOf = (s: string) => s.trim().toLowerCase().replace(/[\s·\-_・]/g, "");
  for (const prev of existingPlaces) {
    const k = keyOf(prev.name);
    const updated = parsed.places.find(p => keyOf(p.name) === k);
    merged.push(updated ? {
      ...prev,
      description: prev.description || updated.description,
      category: prev.category ?? updated.category,
      district: prev.district || updated.district,
      address: prev.address || updated.address,
      x: Number.isFinite(prev.x) ? prev.x : updated.x,
      y: Number.isFinite(prev.y) ? prev.y : updated.y,
    } : prev);
    if (k) usedKeys.add(k);
  }
  for (const next of parsed.places) {
    const k = keyOf(next.name);
    if (!k || usedKeys.has(k)) continue;
    usedKeys.add(k);
    merged.push(next);
  }
  const finalPlaces = ensurePlacesHaveValidCoordinates(merged, parsed.vectorLayer ?? page.vectorLayer);
  return {
    description: trimmedDesc,
    places: finalPlaces,
    vectorLayer: parsed.vectorLayer ?? page.vectorLayer,
    country: parsed.country ?? atlas.country,
    city: parsed.city ?? atlas.city,
    scaleMetersPer1000: parsed.scaleMetersPer1000,
  };
}

/** 大地图一键生成方案（与 generatePlaceInteriorPlan 对称：免生图直接输出全部地点、坐标与街道/水系/片区矢量底图）。 */
export async function generateBigMapOneClickPlan(
  lead: Character,
  atlas: FacingAtlas,
  page: FacingMapPage,
  characters: Character[],
  preferences: MapPreferences,
  signal: AbortSignal,
  requirement = "",
  sources?: MapGenerationSources,
): Promise<MapPlan> {
  // 若当前页已经有一段详实的地图描述，直接按描述穷尽提取地点与街道，保证描述与地点清单 100% 同步
  if (page.description.trim().length >= 36 && !requirement.trim()) {
    return extractPlacesAndVectorFromDescription(lead, atlas, page, page.description, page.places, preferences, signal);
  }
  const effectiveReq = requirement.trim()
    || `请完整规划「${page.name}」的大地图：生成完整城市/区域布局描述、把描述中提到的每一个具名地点全部放进 places 清单（8~16个）并自动分配合理坐标，同时画出完整的片区、河流、主干道、街道与地铁线矢量底图。`;
  return planFacingMap(lead, atlas, page, characters, effectiveReq, preferences, signal, undefined, sources);
}

/** 按现实地理方位，生成一整张指定城市/国外旅游目的地的纯文本现代矢量地图方案。 */
export async function generateRealWorldRegionPlan(
  lead: Character,
  regionName: string,
  seedPlaces: Array<{ name: string; note?: string }>,
  preferences: MapPreferences,
  signal: AbortSignal,
  extraContext?: string,
): Promise<MapPlan> {
  const input = {
    目标现实地区: regionName,
    必须纳入的日程地点: seedPlaces,
    参考角色: { name: lead.name, persona: lead.persona?.slice(0, 600) },
    补充背景: extraContext || undefined,
    额外提示词: preferences.descriptionPrompt || undefined,
  };
  const raw = await request(lead, [
    "你要根据现实世界的真实地理信息，为面对面互动地图生成一整张城市/旅游目的地的现代地图 App 风格纯文本矢量地图。",
    "严格遵守现实世界地理方位（北上南下、西左东右）：标出该地真实的主要片区/行政区（district/commercial/residential）、真实公园绿地（park）、真实河流/海湾（water）、真实主干道/地铁环线（highway/avenue/metro/river）。",
    "生成 7~12 个真实存在的代表性地标、商圈、交通枢纽、住宿/餐饮与打卡点，并且必须把「必须纳入的日程地点」全部收录进 places 中，按真实相对位置落点（坐标 80~920 之间，避免重叠）。",
    "请给出真实的 scaleMetersPer1000（整张城市图 1000 单位对应的现实米数，通常 5000~25000）。只返回合法 JSON：",
    '{"country":"所属国家","city":"城市/地区名","scaleMetersPer1000":12000,"description":"该地区真实地理格局与风貌描述","places":[{"name":"真实地标或日程地点","description":"简短特色介绍","category":"landmark|food|shop|transit|park|culture|hotel|home|work|other","district":"所属区/街区","address":"真实方位或地段","x":420,"y":360}],"vectorLayer":{"style":"city","regionLabel":"国家 · 城市","scaleHint":"约 4 km","zones":[{"name":"真实街区/公园/水系名","kind":"district|park|water|commercial|residential|campus","x":100,"y":120,"width":260,"height":200}],"roads":[{"name":"真实主干道/河流/地铁线","kind":"highway|avenue|street|metro|river","points":[{"x":80,"y":500},{"x":920,"y":460}]}]}}',
  ].join("\n"), JSON.stringify(input), signal);
  return parseMapPlan(raw, { isInterior: false, fallbackRegion: regionName });
}
export async function mapTileReference(tile: MapTile, direction: MapExtension["direction"]) {
  const source = await getThemeAssetDataUrl(tile.mediaId);
  if (!source) throw new Error("地图参考图片无法读取。");
  const image = new Image();
  await new Promise<void>((resolve, reject) => { image.onload = () => resolve(); image.onerror = () => reject(new Error("地图参考图片无法读取。")); image.src = source; });
  const canvas = document.createElement("canvas");
  const horizontal = direction === "left" || direction === "right";
  const cropWidth = horizontal ? Math.max(1, Math.round(image.naturalWidth * .18)) : image.naturalWidth;
  const cropHeight = horizontal ? image.naturalHeight : Math.max(1, Math.round(image.naturalHeight * .18));
  canvas.width = cropWidth; canvas.height = cropHeight;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("无法读取地图边缘。");
  context.drawImage(image, direction === "right" ? image.naturalWidth - cropWidth : 0,
    direction === "bottom" ? image.naturalHeight - cropHeight : 0, cropWidth, cropHeight, 0, 0, cropWidth, cropHeight);
  return canvas.toDataURL("image/png");
}
export function extensionPosition(tile: MapTile | undefined, direction: MapExtension["direction"], width: number, height: number): MapPoint {
  if (!tile) return { x: 0, y: 0 };
  return { x: tile.x + (direction === "right" ? tile.width * .82 : direction === "left" ? -width + tile.width * .18 : 0),
    y: tile.y + (direction === "bottom" ? tile.height * .82 : direction === "top" ? -height + tile.height * .18 : 0) };
}
export async function refineFacingMapPlan(lead: Character, plan: MapPlan, requirement: string, preferences: MapPreferences, signal: AbortSignal, sources?: MapGenerationSources): Promise<MapPlan> {
  const raw = await request(lead, [
    "根据用户补充要求继续扩充、润色已有地图文字方案。以原方案为基础，保留未要求修改的地点名称、坐标与空间关系；按要求增加地点、区域和矢量道路。返回完整更新后的方案。",
    "【地点与街道强一致规则】凡是在更新后的 description 中提及的所有具名地点、建筑、地标、医院、学校、宅邸、商铺、街道、酒吧、码头、公园等，必须全部同步列出到 places 数组中（不得遗漏），同时必须输出完整的 vectorLayer（包含片区 zones 以及河流/主干道/街道/地铁 roads）和 scaleMetersPer1000。",
    preferences.realWorldGeography !== false ? "新增或调整的现实地点与街区应尽量符合现实地理方位。" : "",
    '只返回JSON：{"country":"可选","city":"可选","scaleMetersPer1000":10000,"description":"完整画面描述","places":[{"name":"地点名","description":"介绍","category":"home|work|food|shop|transit|park|culture|hotel|landmark|room|other","district":"街区或楼层","address":"方位","x":300,"y":450}],"vectorLayer":{"style":"city或interior","regionLabel":"标题","scaleHint":"约 3 km","zones":[{"name":"片区名","kind":"district|park|water|commercial|residential|campus|building|room|corridor","x":80,"y":80,"width":260,"height":200}],"roads":[{"name":"街道/河流名","kind":"river|highway|avenue|street|metro|corridor","points":[{"x":80,"y":500},{"x":920,"y":480}]}]}}。坐标归一化至0到1000。',
  ].filter(Boolean).join("\n"), JSON.stringify({ 原方案: plan, 参考资料: mapGenerationSources(sources), 补充要求: requirement, 额外提示词: preferences.descriptionPrompt, 宽高: [preferences.width, preferences.height] }), signal);
  const result = parseMapPlan(raw, { isInterior: plan.vectorLayer?.style === "interior", fallbackRegion: plan.vectorLayer?.regionLabel });
  return {
    ...result,
    vectorLayer: result.vectorLayer ?? plan.vectorLayer,
    places: result.places.map(place => ({ ...place, id: plan.places.find(item => item.name === place.name)?.id ?? place.id })),
  };
}
export async function polishMapTilePlan(lead: Character, plan: MapPlan, requirement: string, preferences: MapPreferences, signal: AbortSignal, sources?: MapGenerationSources): Promise<MapPlan> {
  const raw = await request(lead, [
    "根据用户要求润色已有地图的画面描述与地点介绍。保持原有地点ID和坐标，不增删地点，补足建筑、房间、材质、光线、空间布局和通道细节。只返回JSON。",
    '返回 {"description":"完整的地图绘图描述","places":[{"id":"原ID","description":"润色后的地点介绍"}]}。',
  ].join("\n"), JSON.stringify({ 原方案: plan, 参考资料: mapGenerationSources(sources), 用户要求: requirement, 额外提示词: preferences.descriptionPrompt, 宽高: [preferences.width, preferences.height] }), signal);
  const data = object(JSON.parse(jsonrepair(raw)));
  if (!text(data.description)) throw new Error("未返回有效的地图描述，请重试。");
  const places = Array.isArray(data.places) ? data.places.map(object) : [];
  return { description: text(data.description), places: plan.places.map(place => ({ ...place,
    description: text(places.find(item => item.id === place.id)?.description) || place.description })) };
}
export async function renderFacingMap(lead: Character, plan: MapPlan, preferences: MapPreferences, signal: AbortSignal, extension?: MapExtension, referenceTile?: MapTile, sources?: MapGenerationSources) {
  const configured = resolveConfiguredImageGenerationSettings(lead.id, "facing");
  const width = preferences.width, height = preferences.height;
  if (![width, height].every(value => Number.isSafeInteger(value) && value > 0)) throw new Error("请填写有效的图片宽高。");
  const selected = configured.openaiPresets?.find(preset => preset.id === configured.activeOpenAiPresetId) ?? configured.openaiPresets?.[0];
  const settings = { ...configured, size: `${width}x${height}`, openaiPresets: selected
    ? [{ ...selected, size: `${width}x${height}` }] : undefined };
  if (settings.provider === "novelai") {
    if (extension || referenceTile) throw new Error("地图扩展或参考原图重生需要支持参考图的生图接口，请切换面对面的生图配置。");
    if (!isNovelAiResolution(settings.size)) throw new Error("这个尺寸不受当前 NovelAI 配置支持，请修改宽高。");
    const novel = configured.novelai;
    if (novel) settings.novelai = { ...novel, presets: novel.presets.map(preset => ({ ...preset, resolution: settings.size })) };
  }
  const edge = extension?.tile ? await mapTileReference(extension.tile, extension.direction) : undefined;
  const original = referenceTile ? await getThemeAssetDataUrl(referenceTile.mediaId) : undefined;
  if (referenceTile && !original) throw new Error("原图读取失败，请关闭参考原图后重试。");
  const result = await generateImageFromConfiguredApi({ persistResult: false, characterId: lead.id, appId: "facing", settings,
    description: [plan.description, "只画地图底图，地点名称、头像与UI由程序叠加。", sources ? JSON.stringify(mapGenerationSources(sources)) : "",
      extension ? `本图向原地图的${{ left: "左", right: "右", top: "上", bottom: "下" }[extension.direction]}侧扩展；参考图是原图相邻边缘，请在新图对应边缘保留18%的衔接画面，续接道路、河流、建筑尺度与光线。` : "",
      referenceTile ? "参考图是正在修改的地图图块。按新描述更新这块地图，保留原有布局、建筑身份及空间关系，适应新的宽高比例。" : "",
      preferences.imagePrompt].filter(Boolean).join("\n"),
    explicitReferenceImage: edge ?? original ?? undefined,
    referenceSelection: settings.provider === "novelai" ? undefined : { character: false, user: false },
    signal });
  if (!result) throw new Error("请先启用并配置面对面的生图 API。");
  return result;
}
export async function calibrateFacingMap(lead: Character, page: FacingMapPage, signal: AbortSignal): Promise<MapPlace[]> {
  if (!page.tiles.length || !page.places.length) throw new Error("先添加地图图片与地点。");
  const raw = await request(lead, [
    "识别地图建筑或房间，对照地点列表返回对应的精确坐标。图片依次标明各自的全图边界。",
    "坐标使用整个地图的坐标系。只填写能够识别的地点，无法辨认时省略，保留地点原ID。",
    '仅返回 {"places":[{"id":"地点ID","x":100,"y":200}]}。',
  ].join("\n"), [
    { type: "text", text: JSON.stringify({ 地点: page.places }) },
    ...await Promise.all(page.tiles.map(async tile => {
      const url = await getThemeAssetDataUrl(tile.mediaId);
      if (!url) throw new Error("地图图片无法读取。");
      return [
        { type: "text" as const, text: JSON.stringify({ 图片边界: { x: tile.x, y: tile.y, width: tile.width, height: tile.height } }) },
        { type: "image_url" as const, image_url: { url, detail: "auto" as const } },
      ];
    })).then(parts => parts.flat()),
  ], signal, true);
  const found = object(JSON.parse(jsonrepair(raw))).places;
  if (!Array.isArray(found)) throw new Error("未能读取校准结果。");
  return page.places.map(place => {
    const point = found.map(object).find(item => item.id === place.id);
    return point && typeof point.x === "number" && Number.isFinite(point.x) && typeof point.y === "number" && Number.isFinite(point.y)
      ? { ...place, x: point.x, y: point.y } : place;
  });
}
async function characterMemory(character: Character) {
  const timeline = await loadNativeTimelineAsync(character.id, { appId: "facing" });
  const recent = prepareShortTermContext(character.id, "facing", { history: [], timeline });
  const config = loadMemoryConfig();
  const [core, long] = await Promise.all([retrieveCoreMemoriesForPrompt(character.id, config), retrieveMemoriesForPrompt(character.id, "当前位置、活动、出行计划、邀约与日程", config)]);
  return { id: character.id, name: character.name, persona: character.persona,
    近期记忆: recent.unifiedRecentItems, 核心记忆: core ? formatCoreMemories(core) : "", 长期记忆: long ? formatLongTermMemories(long) : "" };
}
export async function refreshMapActivities(lead: Character, atlas: FacingAtlas, characters: Character[], signal: AbortSignal): Promise<MapSnapshot> {
  const residents=new Set(mapResidentIds(atlas));
  const members = characters.filter(character => residents.has(character.id));
  if (!members.length) return { id: facingId(), createdAt: new Date().toISOString(), entries: [] };
  const memory: Awaited<ReturnType<typeof characterMemory>>[] = [];
  for(let index=0;index<members.length;index+=4){throwIfAborted(signal);memory.push(...await Promise.all(members.slice(index,index+4).map(characterMemory)));await new Promise<void>(resolve=>setTimeout(resolve,0));}
  throwIfAborted(signal);
  const createdAt = new Date().toISOString();
  // Map history is independently stored and can outlive deleted character memories.
  // Never feed previous generated locations or the visit table back into a memory-based refresh.
  const input = { 当前时间: createdAt, 角色资料与记忆: memory,
    可选地点: atlas.pages.flatMap(page => page.places.map(place => ({ id: place.id, path: mapPlacePath(atlas, place.id), description: place.description }))) };
  if (!input.可选地点.length) throw new Error("先添加地图地点，再刷新角色动向。");
  const raw = await request(lead, [
    "只根据本次提供的各角色有效记忆、设定和当前时间，一次推算他们此刻在本世界中的合理位置与活动。",
    "逐个角色独立判断。记忆中曾一起出行，不代表现在仍同行或停在原目的地；结合事件时间、后续记忆和各自作息判断。没有可靠现状依据时按角色设定与当前时刻推算，并在activity中标明是推测。",
    "旧地图动向和独立保存的出行记录不作为本次推算依据，不补回未提供或已删除的经历，不把未来计划当成已发生。",
    "每人返回一条，characterId取自角色资料，placeId必须使用可选地点ID，可定位到内部房间。time填写此活动的ISO时间。",
    '返回 {"entries":[{"characterId":"角色ID","placeId":"地点ID","activity":"正在做什么","time":"ISO时间"}]}。',
  ].join("\n"), JSON.stringify(input), signal);
  const data = object(JSON.parse(jsonrepair(raw))).entries;
  if (!Array.isArray(data)) throw new Error("角色动向格式无效，请重试。");
  const entries = members.map(character => {
    const item = data.map(object).find(entry => entry.characterId === character.id);
    if (!item || !mapPlace(atlas, text(item.placeId)) || !text(item.activity) || !Number.isFinite(Date.parse(text(item.time)))) {
      throw new Error(`${character.name}的动向缺少有效地点或时间，本次结果未保存。`);
    }
    return { characterId: character.id, placeId: text(item.placeId), activity: text(item.activity), time: new Date(text(item.time)).toISOString() };
  });
  return { id: facingId(), createdAt, entries };
}
const invitationJobs = new Set<string>();
export async function answerMapInvitation(lead: Character, atlasId: string, invitationId: string, character: Character, signal: AbortSignal) {
  const jobId = `${invitationId}:${character.id}`;
  if (invitationJobs.has(jobId)) return;
  invitationJobs.add(jobId);
  try {
    const atlas = loadFacingAtlas(atlasId);
    const invitation = atlas?.invitations.find(item => item.id === invitationId);
    const recipient = invitation?.recipients.find(item => item.characterId === character.id);
    if (!atlas || !invitation || !recipient || recipient.status === "accepted" || recipient.status === "declined") return;
    const session = createOrGetSession(character.id, invitation.chatAccountId ?? null);
    const user = loadUserIdentities().find(identity => identity.id === invitation.identityId);
    const destination = mapPlacePath(atlas, invitation.placeId);
    let messageId = recipient.messageId;
    if (!messageId) {
      const party = loadCharacters().filter(item => invitation.recipients.some(recipient => recipient.characterId === item.id)).map(item => item.name).join("、");
      const message = pushChatMessage({ sessionId: session.id, role: "user", senderName: user?.name,
        mediaType: "app_card", content: `邀请你一起前往${destination}。同行角色：${party}。`,
        mediaData: { appName: "面对面", appCardTitle: `邀请你一起去${destination}`, appCardBody: `目的地：${destination}\n同行角色：${party}\n邀请时间：${new Date(invitation.createdAt).toLocaleString("zh-CN")}\n请告诉我你是否愿意一起去。` } });
      messageId = message.id;
      await patchRecipient(atlasId, invitationId, character.id, { messageId, sessionId: session.id, status: "waiting" });
    }
    const existing = loadChatMessages(session.id).find(message => message.role === "assistant" && message.mediaData?.quoteMessageId === messageId);
    let accepted: boolean;
    let reply: string;
    if (existing) { accepted = existing.mediaData?.status === "received"; reply = existing.content; }
    else {
      await patchRecipient(atlasId, invitationId, character.id, { status: "waiting", reply: undefined });
      const built = await buildChatPromptMessages(session, loadChatMessages(session.id), { toolsAllowed: false });
      const raw = await sendLLMRequestPreferStream(built.config, built.preset, [
        ...built.llmMessages, { role: "system", content: `针对最后的出行邀请，结合你的角色设定、记忆、关系和当前安排作出回应。邀请人是${user?.name ?? "用户"}，邀请目的地是${destination}。只输出JSON {"accepted":true或false,"reply":"自然的私聊回应"}。同意才填true。` },
      ], [], { characterName: character.name }, { appId: "facing_map_invitation", signal, skipOutputRegex: true });
      const data = object(JSON.parse(jsonrepair(cleanStreamText(raw, { stripXmlTags: ["think", "thinking"] }).replace(/^```(?:json)?\s*|\s*```$/gi, ""))));
      if (typeof data.accepted !== "boolean" || !text(data.reply)) throw new Error("邀请回应格式无效，可以重试此角色。");
      accepted = data.accepted; reply = text(data.reply);
      pushChatMessage({ sessionId: session.id, role: "assistant", content: reply,
        mediaData: { quoteMessageId: messageId, status: accepted ? "received" : "declined" } });
    }
    await patchRecipient(atlasId, invitationId, character.id, { status: accepted ? "accepted" : "declined", reply });
  } catch (cause) {
    await patchRecipient(atlasId, invitationId, character.id, { status: "failed", reply: cause instanceof Error ? cause.message : "邀请失败，请重试。" });
  } finally { invitationJobs.delete(jobId); }
}
async function patchRecipient(atlasId: string, invitationId: string, characterId: string, patch: Partial<MapInvitation["recipients"][number]>) {
  await updateFacingAtlas(atlasId, atlas => ({ ...atlas, invitations: atlas.invitations.map(item => item.id !== invitationId ? item : {
    ...item, recipients: item.recipients.map(recipient => recipient.characterId === characterId ? { ...recipient, ...patch } : recipient),
  }) }));
}

export async function enrichMapGenerationSources(sources:MapGenerationSources,signal:AbortSignal):Promise<MapGenerationSources>{
  if(sources.referenceCharacterIds===undefined)return sources;
  const ids=new Set(sources.referenceCharacterIds);
  const selected=sources.characters.filter(character=>ids.has(character.id)&&mapResidentIds(sources.atlas).includes(character.id));
  const memory=[];for(const character of selected){throwIfAborted(signal);memory.push(await characterMemory(character));}
  throwIfAborted(signal);return {...sources,memory};
}
