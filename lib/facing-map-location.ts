"use client";

import { getCharacterWorldGroup } from "./character-world-storage";
import {
  autoGeneratePlaceCoordinates,
  calculateMapLocationDistance,
  getPageScaleMetersPer1000,
  getUserBoundAtlas,
  loadAllFacingAtlases,
  loadFacingAtlas,
  loadFacingAtlases,
  loadUserMapBinding,
  mapActivitySnapshot,
  mapCharacterResidence,
  mapPlace,
  mapPlacePath,
  notifyFacingMapUpdated,
  setUserCurrentMapLocation,
  updateFacingAtlas,
  type FacingAtlas,
  type FacingMapPage,
  type MapDistanceResult,
  type MapPlace,
  type MapPlaceCategory,
  type ResolvedMapLocation,
} from "./facing-map-storage";
import { facingId } from "./facing-storage";
import { resolveCohabitingUserPresence } from "./cohabitation-presence";
import { loadCharacterLifeState, resolveEffectiveCurrentStatus } from "./life-engine-storage";

export type FlattenedAtlasPlace = {
  atlas: FacingAtlas;
  page: FacingMapPage;
  place: MapPlace;
  fullPath: string;
  isInterior: boolean;
  scaleMetersPer1000: number;
};

const IGNORED_GENERIC_LOCATIONS = new Set([
  "未知", "未定", "路上", "途中", "通勤", "通勤中", "回程", "返程", "外面", "外出", "附近",
  "车上", "地铁上", "公交上", "出租车上", "线上", "手机", "微信", "聊天", "某处", "到处", "这里", "那里",
]);

function normalizeMatchKey(name: string): string {
  return name.trim().toLowerCase().replace(/[\s·\-_・,，.。()（）]/g, "");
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

function inferPlaceCategoryLite(name: string): MapPlaceCategory {
  const sample = name.toLowerCase();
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

function findPrimaryLocalAtlas(atlases: FacingAtlas[]): FacingAtlas | undefined {
  return atlases.find(atlas => !atlas.isForeign) ?? atlases[0];
}

function getAtlasesForCharacter(characterId?: string): FacingAtlas[] {
  if (!characterId) return loadAllFacingAtlases();
  const worldId = mapCharacterResidence(characterId) ?? getCharacterWorldGroup(characterId)?.id ?? characterId;
  const worldAtlases = loadFacingAtlases(worldId);
  if (worldAtlases.length) return worldAtlases;
  return loadAllFacingAtlases();
}

/** 展平一张面对面地图下全部页面（含内部平面页）的所有地点与坐标。 */
export function listAtlasPlacesFlattened(atlas: FacingAtlas): FlattenedAtlasPlace[] {
  const result: FlattenedAtlasPlace[] = [];
  for (const page of atlas.pages) {
    const scaleMetersPer1000 = getPageScaleMetersPer1000(page);
    const isInterior = Boolean(page.parentPlaceId) || page.vectorLayer?.style === "interior";
    for (const place of page.places) {
      result.push({
        atlas,
        page,
        place,
        fullPath: mapPlacePath(atlas, place.id) || place.name,
        isInterior,
        scaleMetersPer1000,
      });
    }
  }
  return result;
}

function toResolvedLocation(item: FlattenedAtlasPlace, source: ResolvedMapLocation["source"] = "facing_map"): ResolvedMapLocation {
  return {
    atlasId: item.atlas.id,
    atlasName: item.atlas.name,
    pageId: item.page.id,
    placeId: item.place.id,
    name: item.place.name,
    x: item.place.x,
    y: item.place.y,
    country: item.place.country ?? item.atlas.country,
    city: item.place.city ?? item.atlas.city,
    district: item.place.district,
    address: item.place.address,
    isInterior: item.isInterior,
    scaleMetersPer1000: item.scaleMetersPer1000,
    source,
  };
}

/** 在指定地图列表中按地点名精确/受控模糊匹配坐标点（避免不同地名误撞同一地点）。 */
export function findPlaceInAtlases(atlases: FacingAtlas[], query: string): FlattenedAtlasPlace | undefined {
  const key = normalizeMatchKey(query);
  if (!key) return undefined;
  const all = atlases.flatMap(listAtlasPlacesFlattened);
  const exact = all.find(item => normalizeMatchKey(item.place.name) === key || normalizeMatchKey(item.fullPath) === key);
  if (exact) return exact;
  if (key.length >= 3) {
    const partial = all.find(item => {
      const pk = normalizeMatchKey(item.place.name);
      return pk.length >= 3 && (pk.includes(key) || key.includes(pk));
    });
    if (partial) return partial;
    const byPath = all.find(item => {
      const fk = normalizeMatchKey(item.fullPath);
      return fk.length >= 3 && (fk.includes(key) || key.includes(fk));
    });
    if (byPath) return byPath;
  }
  return undefined;
}

/** 解析角色此刻的真实地图位置（融合：生活引擎当前日程地点 → 面对面动向/到访快照 → 角色的家/主地图）。 */
export function resolveCharacterCurrentMapLocation(characterId?: string, now: Date = new Date()): ResolvedMapLocation | null {
  if (typeof window === "undefined" || !characterId) return null;
  const atlases = getAtlasesForCharacter(characterId);

  // 1. 优先参考生活引擎/日历当前活动地点（修复：先加载 CharacterLifeState 再解构 { status }）
  const lifeState = loadCharacterLifeState(characterId);
  const { status: liveStatus } = resolveEffectiveCurrentStatus(lifeState, now);
  const liveLocationName = liveStatus?.location?.trim();
  if (liveLocationName && isUsableLocationName(cleanLocationName(liveLocationName))) {
    const clean = cleanLocationName(liveLocationName);
    const matched = findPlaceInAtlases(atlases, clean);
    if (matched) return toResolvedLocation(matched, "calendar");
    const primary = findPrimaryLocalAtlas(atlases);
    const rootPage = primary?.pages[0];
    if (primary && rootPage) {
      // 生活状态地点尚未在地图建点时，按地点名生成不与已有地点重叠的稳定坐标，避免退化为同地点
      const pt = autoGeneratePlaceCoordinates(rootPage, {
        name: clean,
        category: inferPlaceCategoryLite(clean),
      });
      return {
        atlasId: primary.id,
        atlasName: primary.name,
        pageId: rootPage.id,
        name: clean,
        x: pt.x,
        y: pt.y,
        country: primary.country,
        city: primary.city,
        isInterior: false,
        scaleMetersPer1000: getPageScaleMetersPer1000(rootPage),
        source: "calendar",
      };
    }
    return {
      atlasId: primary?.id,
      atlasName: primary?.name,
      name: clean,
      country: primary?.country,
      city: primary?.city,
      source: "calendar",
    };
  }

  // 2. 读取面对面地图最新动向快照（含最近共同抵达 visits）
  let bestSnapshotEntry: { atlas: FacingAtlas; placeId: string; timeMs: number } | undefined;
  for (const atlas of atlases) {
    const snapshot = mapActivitySnapshot(atlas);
    const entry = snapshot?.entries.find(item => item.characterId === characterId);
    if (!entry) continue;
    const timeMs = Date.parse(entry.time) || Date.parse(snapshot?.createdAt || "") || 0;
    if (!bestSnapshotEntry || timeMs > bestSnapshotEntry.timeMs) {
      bestSnapshotEntry = { atlas, placeId: entry.placeId, timeMs };
    }
  }
  if (bestSnapshotEntry) {
    const found = mapPlace(bestSnapshotEntry.atlas, bestSnapshotEntry.placeId);
    if (found) {
      return {
        atlasId: bestSnapshotEntry.atlas.id,
        atlasName: bestSnapshotEntry.atlas.name,
        pageId: found.page.id,
        placeId: found.place.id,
        name: found.place.name,
        x: found.place.x,
        y: found.place.y,
        country: found.place.country ?? bestSnapshotEntry.atlas.country,
        city: found.place.city ?? bestSnapshotEntry.atlas.city,
        district: found.place.district,
        address: found.place.address,
        isInterior: Boolean(found.page.parentPlaceId),
        scaleMetersPer1000: getPageScaleMetersPer1000(found.page),
        source: "facing_map",
      };
    }
  }

  // 3. 回退到角色标记的「家」或主地图默认第一个地点
  for (const atlas of atlases) {
    const all = listAtlasPlacesFlattened(atlas);
    const home = all.find(item => item.place.homeCharacterIds?.includes(characterId));
    if (home) return toResolvedLocation(home, "facing_map");
  }
  const primary = findPrimaryLocalAtlas(atlases);
  const first = primary ? listAtlasPlacesFlattened(primary)[0] : undefined;
  return first ? toResolvedLocation(first, "facing_map") : null;
}

/** 解析用户当前的地图位置（严格按 identityId 隔离，显式传入时不回退 .default；同居且未外出时回退角色的家）。 */
export function resolveUserCurrentMapLocation(identityId?: string | null, fallbackCharacterId?: string): ResolvedMapLocation | null {
  if (typeof window === "undefined") return null;
  const hasExplicitIdentity = Boolean(identityId && identityId.trim());
  const key = hasExplicitIdentity ? identityId!.trim() : "default";
  const binding = loadUserMapBinding();
  const snap = hasExplicitIdentity
    ? binding.currentPlaceByIdentity[key]
    : (binding.currentPlaceByIdentity[key] ?? binding.currentPlaceByIdentity.default);

  // 1. 优先检查用户绑定地图的 userPlaces（显式 identityId 绝不串读 .default）
  const boundAtlas = getUserBoundAtlas(identityId);
  if (boundAtlas) {
    const userPlaceId = hasExplicitIdentity
      ? boundAtlas.userPlaces[key]
      : (boundAtlas.userPlaces[key] ?? boundAtlas.userPlaces.default);
    if (userPlaceId) {
      const found = mapPlace(boundAtlas, userPlaceId);
      if (found) {
        return {
          atlasId: boundAtlas.id,
          atlasName: boundAtlas.name,
          pageId: found.page.id,
          placeId: found.place.id,
          name: found.place.name,
          x: found.place.x,
          y: found.place.y,
          country: found.place.country ?? boundAtlas.country,
          city: found.place.city ?? boundAtlas.city,
          district: found.place.district,
          address: found.place.address,
          isInterior: Boolean(found.page.parentPlaceId),
          scaleMetersPer1000: getPageScaleMetersPer1000(found.page),
          source: "user_binding",
        };
      }
    }
  }

  // 2. 用户最近一次位置快照（如刚才在聊天发送过位置）
  if (snap) {
    const atlas = snap.atlasId ? loadFacingAtlas(snap.atlasId) : null;
    const found = atlas && snap.placeId ? mapPlace(atlas, snap.placeId) : undefined;
    const page = found?.page ?? atlas?.pages.find(p => p.id === snap.pageId);
    return {
      atlasId: snap.atlasId,
      atlasName: atlas?.name ?? snap.atlasName,
      pageId: page?.id ?? snap.pageId,
      placeId: found?.place.id ?? snap.placeId,
      name: found?.place.name ?? snap.name,
      x: found?.place.x ?? snap.x,
      y: found?.place.y ?? snap.y,
      country: found?.place.country ?? atlas?.country ?? snap.country,
      city: found?.place.city ?? atlas?.city ?? snap.city,
      district: found?.place.district ?? snap.district,
      address: found?.place.address ?? snap.address,
      isInterior: Boolean(page?.parentPlaceId),
      scaleMetersPer1000: page ? getPageScaleMetersPer1000(page) : undefined,
      source: "user_binding",
    };
  }

  // 3. 回退到角色所属世界地图里记录的 userPlaces（显式 identityId 绝不串读 .default）
  const candidateAtlases = fallbackCharacterId ? getAtlasesForCharacter(fallbackCharacterId) : loadAllFacingAtlases();
  for (const atlas of candidateAtlases) {
    const pid = hasExplicitIdentity
      ? atlas.userPlaces[key]
      : (atlas.userPlaces[key] ?? atlas.userPlaces.default);
    if (!pid) continue;
    const found = mapPlace(atlas, pid);
    if (found) {
      return {
        atlasId: atlas.id,
        atlasName: atlas.name,
        pageId: found.page.id,
        placeId: found.place.id,
        name: found.place.name,
        x: found.place.x,
        y: found.place.y,
        country: found.place.country ?? atlas.country,
        city: found.place.city ?? atlas.city,
        district: found.place.district,
        address: found.place.address,
        isInterior: Boolean(found.page.parentPlaceId),
        scaleMetersPer1000: getPageScaleMetersPer1000(found.page),
        source: "facing_map",
      };
    }
  }

  // 4. 同居兜底：若角色与该绑定用户同居且未在聊天/地图明确外出，默认落位在该角色的「家」
  if (fallbackCharacterId) {
    const cohab = resolveCohabitingUserPresence(fallbackCharacterId);
    const matchesBoundUser = !hasExplicitIdentity || (cohab.boundUserId !== null && cohab.boundUserId === key);
    if (cohab.cohabiting && cohab.isHomeWithCharacter && matchesBoundUser) {
      for (const atlas of candidateAtlases) {
        const all = listAtlasPlacesFlattened(atlas);
        const home = all.find(item => item.place.homeCharacterIds?.includes(fallbackCharacterId))
          ?? all.find(item => item.place.category === "home");
        if (home) {
          return toResolvedLocation(home, "facing_map");
        }
      }
    }
  }

  return null;
}

export type ChatLocationResolutionResult = {
  location: ResolvedMapLocation;
  counterpart: ResolvedMapLocation | null;
  distance?: MapDistanceResult;
  distanceTargetName?: string;
  autoPlaced?: boolean;
};

/**
 * 聊天发送位置 / 角色发送 [位置:xxx] 的统一解析与全自动距离计算引擎：
 * - 用户发位置：匹配或自动落点到用户绑定地图、同步更新用户当前位置、自动计算到角色的距离；
 * - 角色发位置：匹配或自动生成坐标落点到角色面对面地图、自动更新角色动向、自动计算到用户的距离。
 */
export function resolveOrAutoPlaceLocationForChat(params: {
  label: string;
  role: "user" | "assistant";
  characterId?: string;
  characterName?: string;
  identityId?: string | null;
  userName?: string;
  explicit?: Partial<ResolvedMapLocation>;
}): ChatLocationResolutionResult {
  const cleanName = cleanLocationName(params.label || "") || params.label.trim() || "位置";
  let resolved: ResolvedMapLocation | null = null;
  let autoPlaced = false;

  if (params.explicit?.atlasId && (params.explicit.placeId || (typeof params.explicit.x === "number" && typeof params.explicit.y === "number"))) {
    const atlas = loadFacingAtlas(params.explicit.atlasId);
    const found = atlas && params.explicit.placeId ? mapPlace(atlas, params.explicit.placeId) : undefined;
    const page = found?.page ?? atlas?.pages.find(p => p.id === params.explicit?.pageId) ?? atlas?.pages[0];
    resolved = {
      atlasId: params.explicit.atlasId,
      atlasName: atlas?.name ?? params.explicit.atlasName,
      pageId: page?.id ?? params.explicit.pageId,
      placeId: found?.place.id ?? params.explicit.placeId,
      name: params.explicit.name || found?.place.name || cleanName,
      x: found?.place.x ?? params.explicit.x,
      y: found?.place.y ?? params.explicit.y,
      country: found?.place.country ?? atlas?.country ?? params.explicit.country,
      city: found?.place.city ?? atlas?.city ?? params.explicit.city,
      district: found?.place.district ?? params.explicit.district,
      address: found?.place.address ?? params.explicit.address,
      isInterior: Boolean(page?.parentPlaceId),
      scaleMetersPer1000: page ? getPageScaleMetersPer1000(page) : params.explicit.scaleMetersPer1000,
      source: params.role === "user" ? "user_binding" : "facing_map",
    };
  }

  if (!resolved) {
    const boundAtlas = getUserBoundAtlas(params.identityId);
    const charAtlases = getAtlasesForCharacter(params.characterId);
    const searchOrder = params.role === "user"
      ? [boundAtlas, ...charAtlases].filter((a, idx, arr): a is FacingAtlas => Boolean(a) && arr.findIndex(x => x?.id === a!.id) === idx)
      : [...charAtlases, boundAtlas].filter((a, idx, arr): a is FacingAtlas => Boolean(a) && arr.findIndex(x => x?.id === a!.id) === idx);
    const matched = findPlaceInAtlases(searchOrder, cleanName);
    if (matched) {
      resolved = toResolvedLocation(matched, params.role === "user" ? "user_binding" : "facing_map");
    } else {
      const targetAtlas = params.role === "user"
        ? (boundAtlas ?? findPrimaryLocalAtlas(charAtlases))
        : (findPrimaryLocalAtlas(charAtlases) ?? boundAtlas);
      const rootPage = targetAtlas?.pages[0];
      if (targetAtlas && rootPage) {
        const category = inferPlaceCategoryLite(cleanName);
        const point = autoGeneratePlaceCoordinates(rootPage, { name: cleanName, category });
        const newPlaceId = facingId();
        autoPlaced = true;
        resolved = {
          atlasId: targetAtlas.id,
          atlasName: targetAtlas.name,
          pageId: rootPage.id,
          placeId: newPlaceId,
          name: cleanName,
          x: point.x,
          y: point.y,
          country: targetAtlas.country,
          city: targetAtlas.city,
          isInterior: false,
          scaleMetersPer1000: getPageScaleMetersPer1000(rootPage),
          source: params.role === "user" ? "user_binding" : "facing_map",
        };
        if (isUsableLocationName(cleanName)) {
          void updateFacingAtlas(targetAtlas.id, cur => {
            const page0 = cur.pages[0];
            if (!page0 || hasSimilarPlace(page0.places, cleanName)) return cur;
            const nextPlace: MapPlace = {
              id: newPlaceId,
              name: cleanName,
              description: params.role === "user" ? "用户在聊天中分享的位置。" : `${params.characterName || "角色"}在聊天中分享的位置。`,
              category,
              x: point.x,
              y: point.y,
              country: cur.country,
              city: cur.city,
              source: params.role === "user" ? "manual" : "ai",
            };
            const nextSnapshots = [...cur.snapshots];
            if (params.role === "assistant" && params.characterId) {
              const latestSnap = nextSnapshots.at(-1);
              const nowIso = new Date().toISOString();
              const updatedEntries = [
                ...(latestSnap?.entries.filter(e => e.characterId !== params.characterId) ?? []),
                { characterId: params.characterId, placeId: newPlaceId, activity: "在聊天中分享了此处位置", time: nowIso },
              ];
              nextSnapshots.push({ id: facingId(), createdAt: nowIso, entries: updatedEntries });
            }
            return {
              ...cur,
              pages: cur.pages.map((p, idx) => idx === 0 ? { ...p, places: [...p.places, nextPlace] } : p),
              snapshots: nextSnapshots,
            };
          }).then(() => {
            notifyFacingMapUpdated({ atlasId: targetAtlas.id, reason: "chat-location-auto-placed" });
          }).catch(() => {});
        }
      } else {
        resolved = {
          name: cleanName,
          source: "custom",
        };
      }
    }
  }

  if (params.role === "assistant" && params.characterId && resolved.atlasId && resolved.placeId && !autoPlaced) {
    const targetAtlasId = resolved.atlasId;
    const targetPlaceId = resolved.placeId;
    const charId = params.characterId;
    void updateFacingAtlas(targetAtlasId, cur => {
      if (!mapPlace(cur, targetPlaceId)) return cur;
      const latestSnap = cur.snapshots.at(-1);
      const prevEntry = latestSnap?.entries.find(e => e.characterId === charId);
      if (prevEntry?.placeId === targetPlaceId) return cur;
      const nowIso = new Date().toISOString();
      const updatedEntries = [
        ...(latestSnap?.entries.filter(e => e.characterId !== charId) ?? []),
        { characterId: charId, placeId: targetPlaceId, activity: "在聊天中分享了当前位置", time: nowIso },
      ];
      return {
        ...cur,
        snapshots: [...cur.snapshots, { id: facingId(), createdAt: nowIso, entries: updatedEntries }],
      };
    }).catch(() => {});
  }

  if (params.role === "user" && resolved.atlasId && resolved.pageId) {
    void setUserCurrentMapLocation(
      {
        atlasId: resolved.atlasId,
        atlasName: resolved.atlasName,
        pageId: resolved.pageId,
        placeId: resolved.placeId,
        name: resolved.name,
        x: resolved.x ?? 500,
        y: resolved.y ?? 500,
        country: resolved.country,
        city: resolved.city,
        district: resolved.district,
        address: resolved.address,
      },
      params.identityId,
    ).catch(() => {});
  }

  const counterpart = params.role === "user"
    ? resolveCharacterCurrentMapLocation(params.characterId)
    : resolveUserCurrentMapLocation(params.identityId, params.characterId);

  const distance = counterpart ? calculateMapLocationDistance(resolved, counterpart) : undefined;
  const distanceTargetName = counterpart
    ? (params.role === "user" ? (params.characterName || "对方") : (params.userName || "你"))
    : undefined;

  return {
    location: resolved,
    counterpart,
    distance,
    distanceTargetName,
    autoPlaced,
  };
}

/** 构造注入聊天系统提示词的面对面地图位置与距离上下文。 */
export function buildChatMapLocationContextForPrompt(
  characterId?: string,
  identityId?: string | null,
  userName = "用户",
  charName = "你",
): string {
  if (typeof window === "undefined" || !characterId) return "";
  const charLoc = resolveCharacterCurrentMapLocation(characterId);
  const userLoc = resolveUserCurrentMapLocation(identityId, characterId);
  const boundAtlas = getUserBoundAtlas(identityId);
  const charAtlases = getAtlasesForCharacter(characterId);
  if (!charLoc && !userLoc && !boundAtlas && !charAtlases.length) return "";

  const lines: string[] = [];
  if (charLoc) {
    const meta = [
      charLoc.atlasName ? `地图：${charLoc.atlasName}` : "",
      charLoc.district ? `街区：${charLoc.district}` : "",
      charLoc.address ? `方位：${charLoc.address}` : "",
      typeof charLoc.x === "number" && typeof charLoc.y === "number" ? `坐标：(${Math.round(charLoc.x)}, ${Math.round(charLoc.y)})` : "",
    ].filter(Boolean).join("，");
    lines.push(`- ${charName}当前位置：${charLoc.name}${meta ? `（${meta}）` : ""}`);
  }
  if (userLoc) {
    const meta = [
      userLoc.atlasName ? `地图：${userLoc.atlasName}` : "",
      userLoc.district ? `街区：${userLoc.district}` : "",
      typeof userLoc.x === "number" && typeof userLoc.y === "number" ? `坐标：(${Math.round(userLoc.x)}, ${Math.round(userLoc.y)})` : "",
    ].filter(Boolean).join("，");
    lines.push(`- ${userName}当前位置：${userLoc.name}${meta ? `（${meta}）` : ""}`);
  } else if (boundAtlas) {
    lines.push(`- ${userName}已绑定地图：「${boundAtlas.name}」（暂未设定具体定位点）`);
  }
  if (charLoc && userLoc) {
    const dist = calculateMapLocationDistance(charLoc, userLoc);
    if (dist.meters >= 0) {
      lines.push(`- 双方当前直线距离：${dist.text}${dist.detail ? `（${dist.detail}）` : ""}`);
    }
  }
  const primaryAtlas = findPrimaryLocalAtlas(charAtlases);
  const samplePlaces = primaryAtlas?.pages[0]?.places.slice(0, 12).map(p => p.name).filter(Boolean) ?? [];
  if (samplePlaces.length) {
    lines.push(`- 面对面地图已知地点参考：${samplePlaces.join("、")}`);
  }
  lines.push(`- 分享位置协议：当${userName}问你在哪、需要发定位、报平安或约定见面时，你可以发送 [位置:具体地点名] 分享当前位置卡片（系统会自动匹配面对面地图坐标并计算你与${userName}的实时距离）。`);

  return lines.join("\n");
}
