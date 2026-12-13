"use client";

import { loadCharacters } from "./character-storage";
import { getCharacterWorldGroup } from "./character-world-storage";
import { generateRealWorldRegionPlan, resolveFacingMapTextApi } from "./facing-map-engine";
import {
  commitMapTextPlan,
  createFacingAtlas,
  loadFacingAtlases,
  loadMapPreferences,
  mapCharacterResidence,
  notifyFacingMapUpdated,
  updateFacingAtlas,
  type FacingAtlas,
  type MapPlace,
  type MapPlaceCategory,
  type MapPoint,
} from "./facing-map-storage";
import { facingId } from "./facing-storage";
import type { LifeTemporaryTrip } from "./life-engine-types";

export type CalendarLocationInput = {
  name: string;
  tier?: number;
  note?: string;
  detail?: string;
};

export type CalendarMapSyncInput = {
  locations?: CalendarLocationInput[];
  temporaryTrip?: LifeTemporaryTrip | null;
  reason?: string;
};

export type CalendarMapSyncResult = {
  addedLocalPlaces: string[];
  addedForeignPlaces: string[];
  triggeredForeignRegions: string[];
};

export type ForeignMapJobInfo = {
  key: string;
  worldId: string;
  regionLabel: string;
  startedAt: string;
};

const FOREIGN_GEO_CATALOG: Array<{ country: string; city?: string; keywords: string[] }> = [
  { country: "日本", city: "东京", keywords: ["东京", "涩谷", "新宿", "浅草", "银座", "秋叶原", "表参道", "原宿", "上野", "池袋", "六本木", "台场", "晴空塔", "羽田", "成田", "tokyo", "shibuya", "shinjuku"] },
  { country: "日本", city: "京都", keywords: ["京都", "清水寺", "伏见稻荷", "岚山", "祇园", "祗园", "金阁寺", "kyoto"] },
  { country: "日本", city: "大阪", keywords: ["大阪", "道顿堀", "心斋桥", "梅田", "环球影城大阪", "osaka"] },
  { country: "日本", city: "北海道", keywords: ["北海道", "札幌", "小樽", "函馆", "富良野", "hokkaido", "sapporo"] },
  { country: "日本", city: "冲绳", keywords: ["冲绳", "那霸", "okinawa"] },
  { country: "日本", city: "奈良", keywords: ["奈良", "nara"] },
  { country: "日本", city: "横滨", keywords: ["横滨", "yokohama"] },
  { country: "日本", city: "镰仓", keywords: ["镰仓", "江之岛", "kamakura"] },
  { country: "日本", city: "箱根", keywords: ["箱根", "富士山", "河口湖", "hakone"] },
  { country: "日本", city: "福冈", keywords: ["福冈", "fukuoka"] },
  { country: "日本", keywords: ["日本", "japan"] },
  { country: "韩国", city: "首尔", keywords: ["首尔", "明洞", "弘大", "江南区", "梨泰院", "圣水洞", "仁川", "景福宫", "seoul"] },
  { country: "韩国", city: "釜山", keywords: ["釜山", "海云台", "busan"] },
  { country: "韩国", city: "济州岛", keywords: ["济州岛", "济州", "jeju"] },
  { country: "韩国", keywords: ["韩国", "korea"] },
  { country: "法国", city: "巴黎", keywords: ["巴黎", "埃菲尔", "卢浮宫", "塞纳河", "香榭丽舍", "蒙马特", "左岸", "凯旋门", "paris"] },
  { country: "法国", city: "尼斯", keywords: ["尼斯", "普罗旺斯", "戛纳", "摩纳哥", "nice"] },
  { country: "法国", keywords: ["法国", "france"] },
  { country: "英国", city: "伦敦", keywords: ["伦敦", "大本钟", "泰晤士", "大英博物馆", "白金汉宫", "希思罗", "剑桥", "牛津", "london"] },
  { country: "英国", city: "爱丁堡", keywords: ["爱丁堡", "苏格兰", "edinburgh"] },
  { country: "英国", keywords: ["英国", "uk", "britain"] },
  { country: "意大利", city: "罗马", keywords: ["罗马", "斗兽场", "梵蒂冈", "许愿池", "rome"] },
  { country: "意大利", city: "米兰", keywords: ["米兰", "milan"] },
  { country: "意大利", city: "威尼斯", keywords: ["威尼斯", "圣马可", "venice"] },
  { country: "意大利", city: "佛罗伦萨", keywords: ["佛罗伦萨", "托斯卡纳", "florence"] },
  { country: "意大利", keywords: ["意大利", "italy"] },
  { country: "瑞士", city: "苏黎世", keywords: ["苏黎世", "少女峰", "因特拉肯", "卢塞恩", "日内瓦", "zurich", "geneva"] },
  { country: "瑞士", keywords: ["瑞士", "switzerland"] },
  { country: "德国", city: "柏林", keywords: ["柏林", "berlin"] },
  { country: "德国", city: "慕尼黑", keywords: ["慕尼黑", "新天鹅堡", "法兰克福", "munich"] },
  { country: "德国", keywords: ["德国", "germany"] },
  { country: "西班牙", city: "巴塞罗那", keywords: ["巴塞罗那", "圣家堂", "barcelona"] },
  { country: "西班牙", city: "马德里", keywords: ["马德里", "madrid"] },
  { country: "西班牙", keywords: ["西班牙", "spain"] },
  { country: "荷兰", city: "阿姆斯特丹", keywords: ["阿姆斯特丹", "荷兰", "amsterdam"] },
  { country: "捷克", city: "布拉格", keywords: ["布拉格", "捷克", "prague"] },
  { country: "奥地利", city: "维也纳", keywords: ["维也纳", "萨尔茨堡", "奥地利", "vienna"] },
  { country: "希腊", city: "圣托里尼", keywords: ["圣托里尼", "雅典", "希腊", "santorini", "athens"] },
  { country: "冰岛", city: "雷克雅未克", keywords: ["冰岛", "雷克雅未克", "蓝湖", "iceland"] },
  { country: "芬兰", city: "赫尔辛基", keywords: ["芬兰", "赫尔辛基", "罗瓦涅米", "finland"] },
  { country: "挪威", city: "奥斯陆", keywords: ["挪威", "奥斯陆", "卑尔根", "norway"] },
  { country: "瑞典", city: "斯德哥尔摩", keywords: ["瑞典", "斯德哥尔摩", "sweden"] },
  { country: "美国", city: "纽约", keywords: ["纽约", "曼哈顿", "布鲁克林", "时代广场", "中央公园", "自由女神", "new york", "nyc"] },
  { country: "美国", city: "洛杉矶", keywords: ["洛杉矶", "好莱坞", "圣莫尼卡", "比弗利", "los angeles"] },
  { country: "美国", city: "旧金山", keywords: ["旧金山", "金门大桥", "硅谷", "san francisco"] },
  { country: "美国", city: "西雅图", keywords: ["西雅图", "波士顿", "芝加哥", "拉斯维加斯", "夏威夷", "seattle"] },
  { country: "美国", keywords: ["美国", "usa", "america"] },
  { country: "加拿大", city: "温哥华", keywords: ["温哥华", "多伦多", "班夫", "蒙特利尔", "加拿大", "canada", "vancouver", "toronto"] },
  { country: "新加坡", city: "新加坡", keywords: ["新加坡", "滨海湾", "圣淘沙", "乌节路", "樟宜", "singapore"] },
  { country: "泰国", city: "曼谷", keywords: ["曼谷", "清迈", "普吉岛", "芭提雅", "泰国", "bangkok", "thailand"] },
  { country: "印度尼西亚", city: "巴厘岛", keywords: ["巴厘岛", "乌布", "印尼", "bali"] },
  { country: "马来西亚", city: "吉隆坡", keywords: ["吉隆坡", "槟城", "沙巴", "仙本那", "马来西亚", "malaysia"] },
  { country: "越南", city: "河内", keywords: ["河内", "胡志明", "芽庄", "富国岛", "越南", "vietnam"] },
  { country: "澳大利亚", city: "悉尼", keywords: ["悉尼", "墨尔本", "布里斯班", "黄金海岸", "大堡礁", "澳大利亚", "澳洲", "sydney", "melbourne"] },
  { country: "新西兰", city: "奥克兰", keywords: ["新西兰", "皇后镇", "奥克兰", "基督城", "new zealand"] },
  { country: "阿联酋", city: "迪拜", keywords: ["迪拜", "阿布扎比", "阿联酋", "dubai"] },
  { country: "马尔代夫", city: "马尔代夫", keywords: ["马尔代夫", "maldives"] },
  { country: "土耳其", city: "伊斯坦布尔", keywords: ["伊斯坦布尔", "卡帕多奇亚", "土耳其", "istanbul", "turkey"] },
  { country: "埃及", city: "开罗", keywords: ["埃及", "开罗", "金字塔", "egypt"] },
];

const IGNORED_GENERIC_LOCATIONS = new Set([
  "未知", "未定", "路上", "途中", "通勤", "通勤中", "回程", "返程", "外面", "外出", "附近",
  "车上", "地铁上", "公交上", "出租车上", "线上", "手机", "微信", "聊天", "某处", "到处", "这里", "那里",
]);

const activeForeignJobs = new Map<string, ForeignMapJobInfo>();

export function getActiveForeignMapJobs(worldId?: string): ForeignMapJobInfo[] {
  const all = Array.from(activeForeignJobs.values());
  return worldId ? all.filter(item => item.worldId === worldId) : all;
}

export function inferPlaceCategory(name: string, note = ""): MapPlaceCategory {
  const sample = `${name} ${note}`.toLowerCase();
  if (/家|公寓|卧室|客厅|宿舍|出租屋|住宅|小区|别墅/.test(sample)) return "home";
  if (/公司|办公室|写字楼|工作室|工位|实验室|会议室|园区|工厂|医院|诊所/.test(sample)) return "work";
  if (/咖啡|茶|餐厅|饭店|食堂|火锅|拉面|烧烤|酒吧|居酒屋|甜品|面包|烘焙|面馆|夜市|小吃|餐馆|cafe|coffee|bistro|bar/.test(sample)) return "food";
  if (/商场|百货|超市|便利店|书店|购物|商业街|步行街|市集|免税|奥特莱斯|mall|market|shop/.test(sample)) return "shop";
  if (/机场|高铁|火车站|地铁|车站|港口|码头|航站楼|station|airport/.test(sample)) return "transit";
  if (/公园|海滩|海边|沙滩|山|湖|河|森林|植物园|动物园|花园|绿道|park|beach/.test(sample)) return "park";
  if (/博物馆|美术馆|展览|画廊|剧院|影院|电影院|音乐厅|图书馆|大学|学校|学院|教堂|寺|神社|museum|gallery|library/.test(sample)) return "culture";
  if (/酒店|旅馆|民宿|度假村|温泉|青旅|hotel|resort|ryokan/.test(sample)) return "hotel";
  if (/塔|广场|古城|古镇|城堡|大桥|景点|景区|地标|展望台|摩天轮|乐园|迪士尼|环球影城|tower|plaza/.test(sample)) return "landmark";
  return "other";
}

function cleanLocationName(raw: string): string {
  return raw
    .replace(/^[#@📍🗺️\s]+/, "")
    .replace(/[（(][^）)]{0,12}[）)]$/g, "")
    .trim()
    .slice(0, 48);
}

function isUsableLocationName(name: string): boolean {
  if (!name || name.length < 2) return false;
  if (IGNORED_GENERIC_LOCATIONS.has(name)) return false;
  if (/^(?:正在|在路上|坐车|开车|打车|坐地铁|坐公交|步行|回家路上|去.+路上)$/.test(name)) return false;
  return true;
}

export type DetectedForeignRegion = {
  country: string;
  city?: string;
  regionLabel: string;
  key: string;
};

/** 结合关键词与 tier=4 判断地点/出行目的地是否属于国外地区（同时参考主地图国家避免把常住国误判为国外）。 */
export function detectForeignRegion(
  text: string,
  tier?: number,
  homeCountry?: string,
): DetectedForeignRegion | null {
  const lower = text.trim().toLowerCase();
  if (!lower) return null;
  const normalizedHome = (homeCountry || "中国").trim().toLowerCase();

  for (const item of FOREIGN_GEO_CATALOG) {
    if (item.country.toLowerCase() === normalizedHome) continue;
    if (item.keywords.some(kw => lower.includes(kw.toLowerCase()))) {
      const label = item.city && item.city !== item.country
        ? `${item.country} · ${item.city}`
        : item.country;
      return {
        country: item.country,
        city: item.city,
        regionLabel: label,
        key: `${item.country}:${item.city || ""}`.toLowerCase(),
      };
    }
  }

  // 若生活引擎明确标记为 Tier 4（境外/长途），即便不在内置词典中也按境外地区处理
  if (tier === 4) {
    const clean = cleanLocationName(text);
    if (clean && !clean.includes(homeCountry || "中国")) {
      return {
        country: clean,
        city: clean,
        regionLabel: clean,
        key: `tier4:${clean.toLowerCase()}`,
      };
    }
  }

  return null;
}

function normalizeMatchKey(name: string): string {
  return name.trim().toLowerCase().replace(/[\s·\-_・,，.。()（）]/g, "");
}

function hasSimilarPlace(places: MapPlace[], candidateName: string): boolean {
  const key = normalizeMatchKey(candidateName);
  if (!key) return true;
  return places.some(place => {
    const existing = normalizeMatchKey(place.name);
    if (!existing) return false;
    if (existing === key) return true;
    if (key.length >= 4 && existing.length >= 4 && (existing.includes(key) || key.includes(existing))) {
      return true;
    }
    return false;
  });
}

/** 在 100~900 坐标空间内，按黄金角螺旋找一个尽量远离现有点位的新落点。 */
function pickNonOverlappingPoint(existing: MapPoint[]): MapPoint {
  if (existing.length === 0) return { x: 500, y: 480 };
  let best: MapPoint = { x: 500, y: 500 };
  let bestMinDist = -1;

  for (let i = 0; i < 48; i += 1) {
    const angle = (i + existing.length) * 2.399963229728653; // golden angle
    const radius = 110 + Math.sqrt(i + 1) * 58;
    const x = Math.round(Math.max(110, Math.min(890, 500 + Math.cos(angle) * radius)));
    const y = Math.round(Math.max(110, Math.min(890, 500 + Math.sin(angle) * radius * 0.85)));
    const minDist = existing.reduce((min, pt) => Math.min(min, Math.hypot(pt.x - x, pt.y - y)), Infinity);
    if (minDist >= 150) return { x, y };
    if (minDist > bestMinDist) {
      bestMinDist = minDist;
      best = { x, y };
    }
  }
  return best;
}

function findMatchingForeignAtlas(atlases: FacingAtlas[], region: DetectedForeignRegion): FacingAtlas | undefined {
  const targets = [region.city, region.country, region.regionLabel]
    .filter((s): s is string => Boolean(s))
    .map(normalizeMatchKey);
  return atlases.find(atlas => {
    const atlasKeys = [atlas.city, atlas.country, atlas.name, atlas.autoGeneratedForTrip]
      .filter((s): s is string => Boolean(s))
      .map(normalizeMatchKey);
    if (region.city) {
      const cityKey = normalizeMatchKey(region.city);
      if (atlasKeys.some(k => k.includes(cityKey))) return true;
    }
    return atlas.isForeign === true && targets.some(t => t.length >= 2 && atlasKeys.some(k => k.includes(t)));
  });
}

function findPrimaryLocalAtlas(atlases: FacingAtlas[]): FacingAtlas | undefined {
  return atlases.find(atlas => !atlas.isForeign) ?? atlases[0];
}

async function appendPlacesToAtlasRoot(
  atlasId: string,
  items: Array<{ name: string; description: string; category: MapPlaceCategory; country?: string; city?: string }>,
): Promise<string[]> {
  if (!items.length) return [];
  const added: string[] = [];
  await updateFacingAtlas(atlasId, atlas => {
    const rootPage = atlas.pages[0];
    if (!rootPage) return atlas;
    const nextPlaces = [...rootPage.places];
    for (const item of items) {
      if (hasSimilarPlace(nextPlaces, item.name)) continue;
      const point = pickNonOverlappingPoint(nextPlaces);
      nextPlaces.push({
        id: facingId(),
        name: item.name,
        description: item.description,
        category: item.category,
        x: point.x,
        y: point.y,
        ...(item.country ? { country: item.country } : {}),
        ...(item.city ? { city: item.city } : {}),
        source: "calendar",
      });
      added.push(item.name);
    }
    if (!added.length) return atlas;
    return {
      ...atlas,
      pages: atlas.pages.map((p, idx) => (idx === 0 ? { ...p, places: nextPlaces } : p)),
    };
  });
  if (added.length) {
    notifyFacingMapUpdated({ atlasId, reason: "calendar-places-added", message: `已从日程同步 ${added.length} 个新地点到面对面地图` });
  }
  return added;
}

/** 后台为国外旅游/出差目的地自动生成整张基于现实地理的纯文本矢量地图（不覆盖本地主地图）。 */
async function generateForeignAtlasInBackground(params: {
  characterId: string;
  worldId: string;
  residentIds: string[];
  worldBookIds: string[];
  region: DetectedForeignRegion;
  seedPlaces: Array<{ name: string; note?: string }>;
  reason?: string;
}): Promise<void> {
  const jobKey = `${params.worldId}:${params.region.key}`;
  if (activeForeignJobs.has(jobKey)) return;

  // 二次检查：如果刚才已经建好了，直接追加地点即可
  const existingNow = findMatchingForeignAtlas(loadFacingAtlases(params.worldId), params.region);
  if (existingNow) {
    await appendPlacesToAtlasRoot(
      existingNow.id,
      params.seedPlaces.map(p => ({
        name: p.name,
        description: p.note || `日程中在${params.region.regionLabel}到访的地点。`,
        category: inferPlaceCategory(p.name, p.note),
        country: params.region.country,
        city: params.region.city,
      })),
    );
    return;
  }

  const jobInfo: ForeignMapJobInfo = {
    key: jobKey,
    worldId: params.worldId,
    regionLabel: params.region.regionLabel,
    startedAt: new Date().toISOString(),
  };
  activeForeignJobs.set(jobKey, jobInfo);
  notifyFacingMapUpdated({
    worldId: params.worldId,
    reason: "foreign-map-started",
    message: `检测到境外地点，正在后台生成「${params.region.regionLabel}」地图…`,
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 90_000);
  try {
    const character = loadCharacters().find(c => c.id === params.characterId);
    const prefs = loadMapPreferences();
    const api = resolveFacingMapTextApi(params.characterId);

    let atlas = await createFacingAtlas(
      params.worldId,
      `${params.region.regionLabel} · 旅途地图`,
      params.residentIds,
      params.worldBookIds,
    );
    atlas = await updateFacingAtlas(atlas.id, current => ({
      ...current,
      country: params.region.country,
      city: params.region.city || params.region.country,
      isForeign: true,
      autoGeneratedForTrip: params.region.regionLabel,
    }));

    const rootPageId = atlas.pages[0]?.id;
    if (!rootPageId) return;

    if (character && api) {
      try {
        const plan = await generateRealWorldRegionPlan(
          character,
          params.region.regionLabel,
          params.seedPlaces,
          prefs,
          controller.signal,
          params.reason ? `出行原因：${params.reason}` : undefined,
        );
        // 标记来自日程的种子地点
        const seedKeys = new Set(params.seedPlaces.map(item => normalizeMatchKey(item.name)));
        const enrichedPlaces: MapPlace[] = plan.places.map(place => ({
          ...place,
          country: place.country || plan.country || params.region.country,
          city: place.city || plan.city || params.region.city,
          source: seedKeys.has(normalizeMatchKey(place.name)) ? "calendar" : "ai",
        }));
        // 确保所有日程种子地点都在地图中
        for (const seed of params.seedPlaces) {
          if (!hasSimilarPlace(enrichedPlaces, seed.name)) {
            const pt = pickNonOverlappingPoint(enrichedPlaces);
            enrichedPlaces.push({
              id: facingId(),
              name: seed.name,
              description: seed.note || `在${params.region.regionLabel}行程中到访的地点。`,
              category: inferPlaceCategory(seed.name, seed.note),
              country: params.region.country,
              city: params.region.city,
              x: pt.x,
              y: pt.y,
              source: "calendar",
            });
          }
        }
        await commitMapTextPlan(
          atlas.id,
          rootPageId,
          {
            description: plan.description,
            places: enrichedPlaces,
            vectorLayer: plan.vectorLayer ?? {
              style: "city",
              regionLabel: params.region.regionLabel,
              scaleHint: "约 5 km",
              zones: [],
              roads: [],
            },
            country: plan.country || params.region.country,
            city: plan.city || params.region.city,
          },
          { replaceExisting: true },
        );
        notifyFacingMapUpdated({
          worldId: params.worldId,
          atlasId: atlas.id,
          reason: "foreign-map-ready",
          message: `已在后台自动生成「${params.region.regionLabel}」现实地图（含 ${enrichedPlaces.length} 个地点）`,
        });
        return;
      } catch (err) {
        console.warn("[FacingCalendarBridge] AI foreign map generation failed, falling back to basic text map:", err);
      }
    }

    // 兜底：没有配置文字 API 或请求超时时，先落地基础纯文本地图，不丢任何日程地点
    const fallbackPlaces: MapPlace[] = [];
    for (const seed of params.seedPlaces) {
      if (hasSimilarPlace(fallbackPlaces, seed.name)) continue;
      const pt = pickNonOverlappingPoint(fallbackPlaces);
      fallbackPlaces.push({
        id: facingId(),
        name: seed.name,
        description: seed.note || `在${params.region.regionLabel}行程中记录的地点。`,
        category: inferPlaceCategory(seed.name, seed.note),
        country: params.region.country,
        city: params.region.city,
        x: pt.x,
        y: pt.y,
        source: "calendar",
      });
    }
    if (fallbackPlaces.length === 0) {
      fallbackPlaces.push({
        id: facingId(),
        name: params.region.city || params.region.country,
        description: `${params.region.regionLabel}核心区域，可在面对面地图中点击「生成地图」补全更多真实地标。`,
        category: "landmark",
        country: params.region.country,
        city: params.region.city,
        x: 500,
        y: 500,
        source: "calendar",
      });
    }
    await commitMapTextPlan(
      atlas.id,
      rootPageId,
      {
        description: `${params.region.regionLabel}纯文本基础地图（可在面对面地图中一键 AI 补全现实街区与地标）。`,
        places: fallbackPlaces,
        vectorLayer: {
          style: "city",
          regionLabel: params.region.regionLabel,
          scaleHint: "约 5 km",
          zones: [{ id: facingId(), name: `${params.region.city || params.region.country}中心区`, kind: "district", x: 180, y: 180, width: 640, height: 640 }],
          roads: [],
        },
        country: params.region.country,
        city: params.region.city,
      },
      { replaceExisting: true },
    );
    notifyFacingMapUpdated({
      worldId: params.worldId,
      atlasId: atlas.id,
      reason: "foreign-map-ready",
      message: `已创建「${params.region.regionLabel}」基础地图`,
    });
  } finally {
    clearTimeout(timeout);
    activeForeignJobs.delete(jobKey);
    notifyFacingMapUpdated({ worldId: params.worldId, reason: "foreign-map-finished" });
  }
}

/**
 * 日程 → 面对面地图同步入口：
 * - 普通本地新地点：自动去重并存入角色绑定的面对面主地图；
 * - 境外/国外新地点（或境外临时旅行）：自动定位或后台静默生成整张国外现实地图！
 */
export async function syncCalendarLocationsToFacingMap(
  characterId: string,
  input: CalendarMapSyncInput,
): Promise<CalendarMapSyncResult> {
  const empty: CalendarMapSyncResult = { addedLocalPlaces: [], addedForeignPlaces: [], triggeredForeignRegions: [] };
  if (typeof window === "undefined" || !characterId) return empty;

  const prefs = loadMapPreferences();
  if (prefs.syncFromCalendar === false) return empty;

  const character = loadCharacters().find(c => c.id === characterId);
  if (!character) return empty;

  const worldId = mapCharacterResidence(characterId) ?? getCharacterWorldGroup(characterId)?.id ?? characterId;
  const worldGroup = getCharacterWorldGroup(characterId);
  let atlases = loadFacingAtlases(worldId);

  // 收集本次所有有效候选地点
  const rawLocations: CalendarLocationInput[] = [...(input.locations ?? [])];
  const trip = input.temporaryTrip;
  if (trip?.destination) {
    for (const p of trip.places ?? []) {
      rawLocations.push({ name: p, tier: trip.tier, note: `${trip.destination} · ${trip.reason}` });
    }
    if (!trip.places?.length) {
      rawLocations.push({ name: trip.destination, tier: trip.tier, note: trip.reason });
    }
  }

  const deduped = new Map<string, CalendarLocationInput>();
  for (const item of rawLocations) {
    const clean = cleanLocationName(item.name || "");
    if (!isUsableLocationName(clean)) continue;
    const key = normalizeMatchKey(clean);
    if (!deduped.has(key)) {
      deduped.set(key, { ...item, name: clean });
    }
  }

  // 如果存在境外 temporaryTrip 但没有具体地点，也要把目的地本身纳入境外建图判断
  const primaryLocal = findPrimaryLocalAtlas(atlases);
  const homeCountry = primaryLocal?.country || "中国";

  const tripForeignRegion = trip?.destination
    ? detectForeignRegion(trip.destination, trip.tier, homeCountry)
    : null;

  const localToAdd: Array<{ name: string; description: string; category: MapPlaceCategory }> = [];
  const foreignBuckets = new Map<string, { region: DetectedForeignRegion; places: Array<{ name: string; note?: string }> }>();

  if (tripForeignRegion) {
    foreignBuckets.set(tripForeignRegion.key, { region: tripForeignRegion, places: [] });
  }

  for (const loc of deduped.values()) {
    const directForeign = detectForeignRegion(`${loc.name} ${loc.note || ""}`, loc.tier, homeCountry);
    const targetForeign = directForeign ?? (loc.tier === 4 ? tripForeignRegion : null);

    if (targetForeign) {
      const bucket = foreignBuckets.get(targetForeign.key) ?? { region: targetForeign, places: [] };
      bucket.places.push({ name: loc.name, note: loc.note || loc.detail });
      foreignBuckets.set(targetForeign.key, bucket);
    } else if (tripForeignRegion && trip?.places?.some(p => normalizeMatchKey(p) === normalizeMatchKey(loc.name))) {
      const bucket = foreignBuckets.get(tripForeignRegion.key)!;
      bucket.places.push({ name: loc.name, note: loc.note || loc.detail });
    } else {
      localToAdd.push({
        name: loc.name,
        description: loc.detail || loc.note || `在${character.name}的日程中出现的地点。`,
        category: inferPlaceCategory(loc.name, loc.note || loc.detail),
      });
    }
  }

  const result: CalendarMapSyncResult = { addedLocalPlaces: [], addedForeignPlaces: [], triggeredForeignRegions: [] };
  const residentIds = primaryLocal?.characterIds?.length
    ? primaryLocal.characterIds
    : (worldGroup?.memberIds?.length ? worldGroup.memberIds : [characterId]);
  const worldBookIds = primaryLocal?.worldBookIds ?? [];

  // 1. 本地新地点 → 存入主地图（如果尚未建地图则自动创建一张默认纯文本本地地图）
  if (localToAdd.length > 0) {
    let targetLocal = primaryLocal;
    if (!targetLocal) {
      targetLocal = await createFacingAtlas(
        worldId,
        worldGroup?.name ? `${worldGroup.name}地图` : `${character.name}的生活地图`,
        residentIds,
        worldBookIds,
      );
      targetLocal = await updateFacingAtlas(targetLocal.id, cur => ({
        ...cur,
        country: "中国",
        isForeign: false,
        pages: cur.pages.map((p, idx) => idx === 0 ? {
          ...p,
          description: `${character.name}的日常活动地图（由日程自动联动同步，可在面对面中按现实地理一键完善或手动修改）。`,
          vectorLayer: {
            style: "city",
            regionLabel: cur.name,
            scaleHint: "约 3 km",
            zones: [{ id: facingId(), name: "日常活动片区", kind: "district", x: 140, y: 140, width: 720, height: 720 }],
            roads: [],
          },
        } : p),
      }));
      atlases = loadFacingAtlases(worldId);
    }
    result.addedLocalPlaces = await appendPlacesToAtlasRoot(targetLocal.id, localToAdd);
  }

  // 2. 境外新地点 → 匹配已有国外地图或后台自动生成整张国外现实地图
  for (const { region, places } of foreignBuckets.values()) {
    const existingForeign = findMatchingForeignAtlas(atlases, region);
    if (existingForeign) {
      const added = await appendPlacesToAtlasRoot(
        existingForeign.id,
        places.map(p => ({
          name: p.name,
          description: p.note || `在${region.regionLabel}日程中到访的地点。`,
          category: inferPlaceCategory(p.name, p.note),
          country: region.country,
          city: region.city,
        })),
      );
      result.addedForeignPlaces.push(...added);
    } else {
      result.triggeredForeignRegions.push(region.regionLabel);
      // 后台静默异步生成整张国外地图，绝不阻塞日程主流程
      void generateForeignAtlasInBackground({
        characterId,
        worldId,
        residentIds,
        worldBookIds,
        region,
        seedPlaces: places,
        reason: trip?.reason || input.reason,
      }).catch(err => {
        console.warn("[FacingCalendarBridge] background foreign atlas failed:", err);
      });
    }
  }

  return result;
}

/** 反向联动：读取角色绑定的面对面地图地点摘要，供日程生活引擎优先复用真实地点。 */
export function getFacingMapContextForLifeEngine(characterId: string): {
  atlasCount: number;
  foreignAtlasCount: number;
  localAtlasName?: string;
  localPlaces: string[];
  foreignAtlases: Array<{ name: string; region: string; places: string[] }>;
} {
  if (typeof window === "undefined" || !characterId) {
    return { atlasCount: 0, foreignAtlasCount: 0, localPlaces: [], foreignAtlases: [] };
  }
  const prefs = loadMapPreferences();
  if (prefs.syncFromCalendar === false) {
    return { atlasCount: 0, foreignAtlasCount: 0, localPlaces: [], foreignAtlases: [] };
  }
  const worldId = mapCharacterResidence(characterId) ?? getCharacterWorldGroup(characterId)?.id ?? characterId;
  const atlases = loadFacingAtlases(worldId);
  if (!atlases.length) {
    return { atlasCount: 0, foreignAtlasCount: 0, localPlaces: [], foreignAtlases: [] };
  }
  const local = findPrimaryLocalAtlas(atlases);
  const localPlaces = local?.pages[0]?.places.map(p => p.name).filter(Boolean).slice(0, 24) ?? [];
  const foreignAtlases = atlases
    .filter(a => a.isForeign)
    .map(a => ({
      name: a.name,
      region: [a.country, a.city].filter(Boolean).join(" · ") || a.name,
      places: a.pages[0]?.places.map(p => p.name).filter(Boolean).slice(0, 12) ?? [],
    }));
  return {
    atlasCount: atlases.length,
    foreignAtlasCount: foreignAtlases.length,
    localAtlasName: local?.name,
    localPlaces,
    foreignAtlases,
  };
}
