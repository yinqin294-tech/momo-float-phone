// lib/shop-geo-engine.ts
// 购物系统阶段 B：面对面地图联动、5 档距离等级推算、虚构城市一次生成永久缓存、天气延误系数与 char 在家/代收判定

import { formatIsoDate } from "./calendar-utils";
import { loadAccountHot, loadAccountProfileCold, seededInt, seededRandom } from "./account-storage";
import { getCharAccountId } from "./account-types";
import { loadCharacters } from "./character-storage";
import { sendLLMRequest } from "./chat-engine";
import {
  listAtlasPlacesFlattened,
  resolveCharacterCurrentMapLocation,
  resolveUserCurrentMapLocation,
} from "./facing-map-location";
import { getPageScaleMetersPer1000, loadAllFacingAtlases, type FacingAtlas } from "./facing-map-storage";
import { loadCharacterLifeState, resolveEffectiveCurrentStatus } from "./life-engine-storage";
import { getCharacterWorldGroup } from "./character-world-storage";
import { resolveEffectiveNpcConfig } from "./world-map-presence";
import { deriveCharacterLocationFromSchedule } from "./world-timeline-query";
import {
  loadShopConfig,
  loadShopGeo,
  makeCityId,
  registerOrUpdateGeoCity,
  resolveShopApiConfig,
} from "./shop-storage";
import type { ShopAddress, ShopDistanceLevel, ShopGeoCity } from "./shop-types";

// ── 1. 从「面对面」地图提取真实地点作为收货地址候选 ─────────────────────────────

export type ShopMapLocationOption = {
  key: string;
  atlasId: string;
  atlasName: string;
  placeId: string;
  cityId: string;
  cityName: string;
  placeName: string;
  district?: string;
  x: number;
  y: number;
  isHomeForCharIds: string[];
};

export function listFacingMapAddressOptions(): ShopMapLocationOption[] {
  if (typeof window === "undefined") return [];
  try {
    const atlases = loadAllFacingAtlases();
    const options: ShopMapLocationOption[] = [];
    for (const atlas of atlases) {
      const fallbackCity = (atlas.city || atlas.name || "本地").trim().slice(0, 14);
      const flattened = listAtlasPlacesFlattened(atlas);
      for (const item of flattened) {
        if (item.isInterior) continue; // 收货地址取室外/楼栋级真实地点
        const cityName = (item.place.city || fallbackCity).trim().slice(0, 14);
        const cityId = makeCityId(cityName);
        options.push({
          key: `${atlas.id}:${item.place.id}`,
          atlasId: atlas.id,
          atlasName: atlas.name,
          placeId: item.place.id,
          cityId,
          cityName,
          placeName: item.place.district
            ? `${item.place.district} · ${item.place.name}`
            : item.place.name,
          district: item.place.district,
          x: item.place.x,
          y: item.place.y,
          isHomeForCharIds: item.place.homeCharacterIds ?? [],
        });
      }
    }
    return options;
  } catch {
    return [];
  }
}

/** 获取用户或指定角色基于「面对面」地图的默认收货地址（若地图无点，则用本地主城回退） */
export function buildDefaultAddressFromFacingMap(params: {
  recipientKind: "user" | "character";
  characterId?: string;
  recipientName: string;
}): ShopAddress {
  const geo = loadShopGeo();
  const localCity = geo.cities.find(c => c.id === geo.localCityId) ?? geo.cities[0];

  if (params.recipientKind === "character" && params.characterId) {
    const opts = listFacingMapAddressOptions();
    const home = opts.find(o => o.isHomeForCharIds.includes(params.characterId!));
    if (home) {
      return {
        id: `addr_char_${params.characterId}`,
        recipientKind: "character",
        recipientId: params.characterId,
        recipientName: params.recipientName,
        cityId: home.cityId,
        cityName: home.cityName,
        placeName: home.placeName,
        atlasId: home.atlasId,
        placeId: home.placeId,
        x: home.x,
        y: home.y,
        note: "来自面对面地图·常住地址",
      };
    }
    const resolved = resolveCharacterCurrentMapLocation(params.characterId);
    if (resolved) {
      const cName = (resolved.city || localCity?.name || "本地").trim().slice(0, 14);
      return {
        id: `addr_char_${params.characterId}`,
        recipientKind: "character",
        recipientId: params.characterId,
        recipientName: params.recipientName,
        cityId: makeCityId(cName),
        cityName: cName,
        placeName: resolved.address || resolved.name || `${params.recipientName}的住处`,
        atlasId: resolved.atlasId,
        placeId: resolved.placeId,
        x: resolved.x,
        y: resolved.y,
        note: "寄给角色",
      };
    }
  } else {
    const userLoc = resolveUserCurrentMapLocation();
    if (userLoc) {
      const cName = (userLoc.city || localCity?.name || "本地").trim().slice(0, 14);
      return {
        id: "addr_user_default",
        recipientKind: "user",
        recipientId: "user",
        recipientName: params.recipientName || "我",
        cityId: makeCityId(cName),
        cityName: cName,
        placeName: userLoc.address || userLoc.name || "默认收货点",
        atlasId: userLoc.atlasId,
        placeId: userLoc.placeId,
        x: userLoc.x,
        y: userLoc.y,
        note: "面对面地图同步",
        isDefault: true,
      };
    }
  }

  return {
    id: params.recipientKind === "character" && params.characterId ? `addr_char_${params.characterId}` : "addr_user_default",
    recipientKind: params.recipientKind,
    recipientId: params.characterId || "user",
    recipientName: params.recipientName || "我",
    cityId: localCity?.id || makeCityId("上海"),
    cityName: localCity?.name || "上海",
    placeName: params.recipientKind === "character" ? `${params.recipientName}的住所` : "常住收货地址",
    isDefault: params.recipientKind === "user",
  };
}

// ── 2. 虚构城市一次生成永久缓存（面对面后续加入同名城市时自动替换） ─────────────────────────────

export async function ensureShopCityRegistered(cityName: string): Promise<ShopGeoCity> {
  const clean = cityName.replace(/[省市区县]/g, m => (m === "市" ? "" : m)).trim().slice(0, 14);
  const geo = loadShopGeo();
  if (!clean) {
    return geo.cities.find(c => c.id === geo.localCityId) ?? geo.cities[0];
  }

  // 1. 优先检查面对面地图是否已有该真实城市（如后续加入则自动替换旧虚构条目）
  if (typeof window !== "undefined") {
    try {
      const atlases = loadAllFacingAtlases();
      const matchedAtlas = atlases.find(a => (a.city || "").trim() === clean || a.name.trim() === clean);
      if (matchedAtlas) {
        const realCity: ShopGeoCity = {
          id: makeCityId(clean),
          name: clean,
          region: (matchedAtlas.country || (matchedAtlas.isForeign ? "海外" : "本地")).slice(0, 12),
          distanceLevel: matchedAtlas.isForeign ? 4 : matchedAtlas.id === geo.cities.find(c => c.id === geo.localCityId)?.atlasId ? 1 : 2,
          source: "facing_map",
          atlasId: matchedAtlas.id,
        };
        return registerOrUpdateGeoCity(realCity);
      }
    } catch {
      // ignore
    }
  }

  // 2. 命中已有缓存直接复用，保持前后一致
  const existing = geo.cities.find(c => c.name === clean || c.id === makeCityId(clean));
  if (existing) return existing;

  // 3. 不在地图也不在城市表：尝试由 AI 虚构一次并永久写入 shop:geo（离线/失败走确定性模板）
  let region = "虚构区域";
  let distanceLevel: ShopDistanceLevel = seededInt(`fic_city_dist:${clean}`, 2, 4) as ShopDistanceLevel;
  const apiConfig = resolveShopApiConfig();
  const isOffline = typeof navigator !== "undefined" && navigator.onLine === false;

  if (!isOffline && apiConfig) {
    try {
      const known = geo.cities.slice(0, 8).map(c => c.name).join("、");
      const raw = await sendLLMRequest(
        apiConfig,
        null,
        [
          {
            role: "user",
            content: [
              `请为电商物流系统虚构城市「${clean}」补充简短地理属性，已有城市参考：${known}。`,
              "只输出一个 JSON 对象，不要解释：",
              '{ "region": "所属虚构区域或地理区（6字内）", "distanceLevel": 2 }',
              "其中 distanceLevel 只能是整数 2（邻近城市）、3（跨区域）或 4（远程）。",
            ].join("\n"),
          },
        ],
        [],
        { characterName: "物流地理" },
        { skipOutputRegex: true, appId: "shopping_geo" },
      );
      const m = raw.match(/\{[\s\S]*\}/);
      if (m) {
        const parsed = JSON.parse(m[0]) as { region?: unknown; distanceLevel?: unknown };
        if (typeof parsed.region === "string" && parsed.region.trim()) {
          region = parsed.region.trim().slice(0, 10);
        }
        const dl = Math.round(Number(parsed.distanceLevel));
        if (dl === 2 || dl === 3 || dl === 4) distanceLevel = dl;
      }
    } catch {
      // fallback to deterministic
    }
  }

  const fictional: ShopGeoCity = {
    id: makeCityId(clean),
    name: clean,
    region,
    distanceLevel,
    source: "fictional",
  };
  return registerOrUpdateGeoCity(fictional);
}

// ── 3. 5 档距离等级计算（同图用坐标比例尺，跨城用城市表关系） ─────────────────────────────

export function computeDeliveryDistanceLevel(params: {
  shipFromCityId: string;
  shipFromCityName: string;
  destAddress: ShopAddress;
}): {
  level: ShopDistanceLevel;
  originCityName: string;
  destCityName: string;
  hubCityName: string;
} {
  const geo = loadShopGeo();
  const originCity = geo.cities.find(c => c.id === params.shipFromCityId || c.name === params.shipFromCityName);
  const destCity = geo.cities.find(c => c.id === params.destAddress.cityId || c.name === params.destAddress.cityName);

  const originName = originCity?.name || params.shipFromCityName || "发货仓";
  const destName = destCity?.name || params.destAddress.cityName || "本地";

  let level: ShopDistanceLevel = 2;

  if (originName === destName) {
    // 同城：若收货地址有面对面地图坐标，按比例尺判别同区(≤4km) 还是同城(>4km)
    if (params.destAddress.atlasId && typeof params.destAddress.x === "number" && typeof params.destAddress.y === "number") {
      try {
        const atlases: FacingAtlas[] = loadAllFacingAtlases();
        const atlas = atlases.find(a => a.id === params.destAddress.atlasId);
        const rootPage = atlas?.pages[0];
        if (rootPage) {
          const scale = getPageScaleMetersPer1000(rootPage);
          // 以地图中心商业仓(500,500)作为同城仓坐标估算
          const dx = params.destAddress.x - 500;
          const dy = params.destAddress.y - 500;
          const meters = (Math.hypot(dx, dy) / 1000) * scale;
          level = meters <= 4000 ? 0 : 1;
        } else {
          level = 1;
        }
      } catch {
        level = 1;
      }
    } else {
      level = seededRandom(`same_city_zone:${params.destAddress.placeName}`) < 0.35 ? 0 : 1;
    }
  } else if (originCity && destCity) {
    if (originCity.region && destCity.region && originCity.region === destCity.region) {
      level = 2;
    } else {
      const diff = Math.abs(originCity.distanceLevel - destCity.distanceLevel);
      if (originCity.distanceLevel === 4 || destCity.distanceLevel === 4 || diff >= 2) {
        level = 4;
      } else {
        level = 3;
      }
    }
  } else {
    level = (originCity?.distanceLevel ?? 3) as ShopDistanceLevel;
  }

  // 转运中心按城市名 + 模板生成（虚构城市也保持一致）
  const hubCityName = level <= 1 ? `${destName}同城分拨中心` : `${originName}区域转运中心`;
  return { level, originCityName: originName, destCityName: destName, hubCityName };
}

// ── 4. 天气模块（按城市+日期确定性模拟，可被物流延误读取，支持设置覆写） ─────────────────────────────

export type ShopWeatherInfo = {
  code: "sunny" | "cloudy" | "rain" | "storm" | "blizzard" | "typhoon";
  label: string;
  isExtreme: boolean;
};

export function getLogisticsWeatherForCity(cityName: string, dateIso = formatIsoDate(new Date())): ShopWeatherInfo {
  const cfg = loadShopConfig().logistics;
  if (cfg.weatherOverride && cfg.weatherOverride !== "auto") {
    const map: Record<Exclude<typeof cfg.weatherOverride, "auto">, ShopWeatherInfo> = {
      sunny: { code: "sunny", label: "晴朗", isExtreme: false },
      rain: { code: "rain", label: "小雨", isExtreme: false },
      storm: { code: "storm", label: "强暴雨预警", isExtreme: true },
      blizzard: { code: "blizzard", label: "暴雪冰冻预警", isExtreme: true },
      typhoon: { code: "typhoon", label: "台风黄色预警", isExtreme: true },
    };
    return map[cfg.weatherOverride];
  }

  const r = seededRandom(`shop_weather:${cityName}:${dateIso.slice(0, 10)}`);
  const month = Number(dateIso.slice(5, 7)) || 6;
  if (r < 0.56) return { code: "sunny", label: "晴", isExtreme: false };
  if (r < 0.80) return { code: "cloudy", label: "多云", isExtreme: false };
  if (r < 0.92) return { code: "rain", label: "小雨", isExtreme: false };
  // ~8% 极端天气，按季节匹配合理类型
  if (month >= 11 || month <= 2) return { code: "blizzard", label: "暴雪降温", isExtreme: true };
  if (month >= 7 && month <= 9) return { code: "typhoon", label: "台风暴雨", isExtreme: true };
  return { code: "storm", label: "强雷暴雨", isExtreme: true };
}

// ── 5. 角色派送日签收/代收判定（按收货地址与生活状态 currentStatus，有保姆优先保姆代收） ─────────────────────────────

export function resolveCharacterDeliveryReceiver(
  characterId: string,
  address: ShopAddress,
  atDate: Date = new Date(),
): {
  mode: "signed_self" | "pickup_delegate";
  holderLabel: string;
  detailText: string;
} {
  const char = loadCharacters().find(c => c.id === characterId);
  const charName = char?.name || address.recipientName || "对方";

  // 1. 阶段 E：优先读唯一时间线「日程 + 派送时刻」派生位置判定 char 是否在收货地
  const life = loadCharacterLifeState(characterId);
  const derived = life.enabled ? deriveCharacterLocationFromSchedule(characterId, atDate) : null;
  const addrPlace = (address.placeName || "").toLowerCase();
  const addrNodeId = address.atlasId && address.placeId ? `map:${address.atlasId}:${address.placeId}` : "";

  let isAtAddress = false;
  if (derived && derived.status !== "unknown") {
    if (derived.status === "moving" || derived.activityState === "sleeping" || derived.availability === "unreachable") {
      // 移动中、熟睡或不可触达：无法本人当面签收，转代收或驿站
      isAtAddress = false;
    } else if (addrNodeId && derived.nodeId && (derived.nodeId === addrNodeId || derived.nodeId === address.placeId)) {
      isAtAddress = true;
    } else if (derived.activityState === "home" && (!address.note || /常住|住处|家|公寓|宿舍/.test(`${address.placeName} ${address.note}`))) {
      isAtAddress = true;
    } else {
      const derivedLocText = `${derived.nodeName || ""} ${derived.activity || ""}`.toLowerCase();
      if (addrPlace.length >= 2 && derivedLocText.includes(addrPlace.slice(0, 4))) {
        isAtAddress = true;
      }
    }
  } else {
    const { status } = resolveEffectiveCurrentStatus(life, atDate);
    const locText = `${status?.location || ""} ${status?.activity || ""}`;
    if (status) {
      if (status.availability === "unreachable") {
        isAtAddress = false;
      } else if (/家|卧室|客厅|公寓|宿舍|宅|住处|家里|在家/.test(locText)) {
        isAtAddress = true;
      } else if (addrPlace.length >= 2 && locText.toLowerCase().includes(addrPlace.slice(0, 4))) {
        isAtAddress = true;
      }
    } else {
      // 若未启用生活状态，按白天外出/晚间在家的常规作息做确定性判定
      const h = atDate.getHours();
      isAtAddress = h < 8 || h >= 19;
    }
  }

  if (isAtAddress) {
    return {
      mode: "signed_self",
      holderLabel: `${charName}本人签收`,
      detailText: `快递已由${charName}本人在「${address.placeName}」当面签收`,
    };
  }

  // 2. 外出不在地址：优先检查同世界关系网里的居家保姆/管家 NPC，其次检查账户副卡/固定支出，否则驿站/门卫
  const allChars = loadCharacters();
  const charById = new Map(allChars.map(c => [c.id, c]));
  const worldGroup = getCharacterWorldGroup(characterId);
  const worldMemberIds = worldGroup ? new Set(worldGroup.memberIds) : null;
  const homeCareNpc = allChars.find(c => {
    if (c.id === characterId) return false;
    if (worldMemberIds && !worldMemberIds.has(c.id)) return false;
    const cfg = resolveEffectiveNpcConfig(c, charById);
    if (!cfg || cfg.npcKind !== "major" || cfg.relatedCharacterId !== characterId) return false;
    return cfg.followRule === "home" || /保姆|管家|阿姨|家政/.test(cfg.relationToChar || "");
  });

  const charAcctId = getCharAccountId(characterId);
  const hot = loadAccountHot(charAcctId);
  const cold = loadAccountProfileCold(charAcctId);

  const hasButlerOrNanny =
    Boolean(homeCareNpc) ||
    Boolean(hot?.subCards.some(c => c.holderType === "npc" && /保姆|管家|阿姨|家政|助理/.test(c.holderName))) ||
    Boolean(cold?.recurringItems.some(i => /保姆|管家|家政|阿姨/.test(i.name) || /保姆|管家/.test(i.payer))) ||
    hot?.tierTag === "wealthy";

  if (hasButlerOrNanny) {
    const npcCard = hot?.subCards.find(c => c.holderType === "npc" && /保姆|管家|阿姨|家政/.test(c.holderName));
    const roleLabel = homeCareNpc?.name || npcCard?.holderName || (hot?.tierTag === "wealthy" ? "管家/保姆" : "保姆");
    return {
      mode: "pickup_delegate",
      holderLabel: `${roleLabel}代收`,
      detailText: `${charName}外出未在家，包裹已由${roleLabel}在「${address.placeName}」代为签收存放`,
    };
  }

  const useGuard = seededRandom(`delegate_kind:${characterId}:${address.id}`) < 0.45;
  const holder = useGuard ? "门卫室代收" : "快递驿站代收";
  return {
    mode: "pickup_delegate",
    holderLabel: holder,
    detailText: `${charName}外出未在「${address.placeName}」，包裹已暂存至${useGuard ? "小区门卫处" : "附近菜鸟驿站"}待取`,
  };
}
