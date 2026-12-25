// lib/shop-storage.ts
// 购物系统存储、体积守卫、城市表同步、稳定哈希、惰性销量、购物车与本地推荐引擎
// 存储键：shop:cache (≤30KB LRU), shop:geo (≤5KB), shop:<账户id> (≤10KB), shop:config

import { formatIsoDate, parseIsoDate } from "./calendar-utils";
import { loadAccountHot, resolveStorageAccountId, seededInt } from "./account-storage";
import { USER_ACCOUNT_ID, type WealthTierTag } from "./account-types";
import { loadCharacters } from "./character-storage";
import { loadAllFacingAtlases } from "./facing-map-storage";
import { kvGet, kvSet, registerDynamicPrefix, registerKvMigration } from "./kv-db";
import { loadCharacterLifeState, resolveEffectiveCurrentStatus } from "./life-engine-storage";
import { loadApiConfigs, loadBindingConfig, resolveBinding } from "./settings-storage";
import type { ApiConfig } from "./settings-types";
import type {
  ShopAccountData,
  ShopCacheStore,
  ShopCartItem,
  ShopCategoryDef,
  ShopConfig,
  ShopCoupon,
  ShopDistanceLevel,
  ShopDomainEventKind,
  ShopGeoCity,
  ShopGeoStore,
  ShopLogisticsSettings,
  ShopMonthlySummary,
  ShopOrder,
  ShopProduct,
  ShopPromoSettings,
  ShopQueryCacheSlot,
  ShopReviewCacheEntry,
  ShopServiceFacts,
  ShopServiceMessage,
  ShopSku,
  ShopStore,
  ShopStoreTier,
  ShopStoreVipRecord,
  ShopStoreVipTier,
} from "./shop-types";

export const SHOP_CACHE_KEY = "shop:cache";
export const SHOP_GEO_KEY = "shop:geo";
export const SHOP_CONFIG_KEY = "shop:config";
export const SHOP_ACCOUNT_PREFIX = "shop:";

export const SHOP_UPDATED_EVENT = "shop-system-updated";
export const SHOP_DOMAIN_EVENT = "shop-domain-event";

export const SHOP_CACHE_MAX_BYTES = 30720; // 30KB
export const SHOP_GEO_MAX_BYTES = 5120; // 5KB
export const SHOP_ACCOUNT_MAX_BYTES = 10240; // 10KB

export const SHOP_CACHE_TTL_DAYS = 3;
export const SHOP_MAX_CART_ITEMS = 30;
export const SHOP_MAX_FAVORITES = 40;
export const SHOP_MAX_CHAR_FAVORITES = 20;
export const SHOP_MAX_CHAR_BROWSING = 30;
export const SHOP_MAX_PAY_FOR_ME = 10;
export const SHOP_MAX_SERVICE_MESSAGES_PER_STORE = 10;
export const SHOP_MAX_SERVICE_THREADS = 8;
export const SHOP_MAX_STORE_VIPS = 12;
export const SHOP_PAGE_SIZE = 20;

const WRITE_DEBOUNCE_MS = 600;

registerKvMigration(SHOP_CACHE_KEY);
registerKvMigration(SHOP_GEO_KEY);
registerKvMigration(SHOP_CONFIG_KEY);
registerDynamicPrefix(SHOP_ACCOUNT_PREFIX);

// ── 默认固定类目表（可配置，AI 不可增删） ─────────────────────────────

export const DEFAULT_SHOP_CATEGORIES: ShopCategoryDef[] = [
  {
    id: "digital",
    name: "数码电子",
    subtitle: "耳机、桌面设备、充电配件与实用小电器",
    icon: "🎧",
    swatchBg: "#eef2ff",
    swatchAccent: "#4f46e5",
    typicalPriceRange: [39, 6800],
    enabled: true,
  },
  {
    id: "fashion",
    name: "服饰穿搭",
    subtitle: "日常成衣、包袋鞋履与质感配饰",
    icon: "🧥",
    swatchBg: "#fdf2f8",
    swatchAccent: "#db2777",
    typicalPriceRange: [49, 5500],
    enabled: true,
  },
  {
    id: "beauty",
    name: "美妆个护",
    subtitle: "护肤彩妆、香氛洗护与仪容小物",
    icon: "🧴",
    swatchBg: "#fff1f2",
    swatchAccent: "#e11d48",
    typicalPriceRange: [25, 3200],
    enabled: true,
  },
  {
    id: "home",
    name: "家居生活",
    subtitle: "收纳器物、床品香薰与餐厨好物",
    icon: "🛋️",
    swatchBg: "#fffbeb",
    swatchAccent: "#d97706",
    typicalPriceRange: [19, 3600],
    enabled: true,
  },
  {
    id: "food",
    name: "食品生鲜",
    subtitle: "咖啡茶饮、地方零食、烘焙与轻食补给",
    icon: "🥐",
    swatchBg: "#f0fdf4",
    swatchAccent: "#16a34a",
    typicalPriceRange: [15, 680],
    enabled: true,
  },
  {
    id: "sports",
    name: "运动户外",
    subtitle: "健身装备、露营器材与通勤防晒",
    icon: "🏃",
    swatchBg: "#ecfeff",
    swatchAccent: "#0891b2",
    typicalPriceRange: [35, 3500],
    enabled: true,
  },
  {
    id: "hobby",
    name: "文创兴趣",
    subtitle: "纸品手账、阅读周边、桌游与手作材料",
    icon: "📓",
    swatchBg: "#f5f3ff",
    swatchAccent: "#7c3aed",
    typicalPriceRange: [18, 1200],
    enabled: true,
  },
  {
    id: "luxury_gift",
    name: "礼赠轻奢",
    subtitle: "礼盒套组、轻奢皮具、腕表与节日臻选",
    icon: "🎁",
    swatchBg: "#fef3c7",
    swatchAccent: "#b45309",
    typicalPriceRange: [168, 28000],
    enabled: true,
  },
];

export const STORE_TIER_LABELS: Record<ShopStoreTier, string> = {
  budget: "平价优选",
  mid: "中端品质",
  premium: "高端甄选",
  luxury: "奢侈臻品",
};

export const STORE_TIER_PRICE_MULTIPLIER: Record<ShopStoreTier, [number, number]> = {
  budget: [0.35, 1.0],
  mid: [0.7, 2.2],
  premium: [1.5, 5.5],
  luxury: [3.5, 18.0],
};

/** 距离等级默认时效与运费配置（供详情估算、客服事实注入与阶段 B 复用） */
export const DEFAULT_SHOP_LOGISTICS_SETTINGS: ShopLogisticsSettings = {
  distanceTiers: {
    0: { label: "同区直达", minHours: 6, maxHours: 24, shippingFee: 0, freeThreshold: 0 },
    1: { label: "同城配送", minHours: 12, maxHours: 36, shippingFee: 6, freeThreshold: 49 },
    2: { label: "邻近城市", minHours: 24, maxHours: 60, shippingFee: 8, freeThreshold: 88 },
    3: { label: "跨区域干线", minHours: 48, maxHours: 96, shippingFee: 12, freeThreshold: 128 },
    4: { label: "远程专线", minHours: 72, maxHours: 144, shippingFee: 18, freeThreshold: 199 },
  },
  autoConfirmDays: 7,
  anomalyRates: {
    delay: 0.06,
    lost: 0.008,
    damaged: 0.015,
    rejected: 0.005,
  },
  extremeWeatherDelayRate: 0.35,
  enableWeatherEffect: true,
  weatherOverride: "auto",
};

export function formatDistanceEtaText(minHours: number, maxHours: number): string {
  const minDays = Math.max(1, Math.round(minHours / 24));
  const maxDays = Math.max(minDays, Math.ceil(maxHours / 24));
  if (maxHours <= 24) return "预计次日达（约 1 天）";
  return minDays === maxDays ? `预计 ${minDays} 天送达` : `预计 ${minDays}–${maxDays} 天送达`;
}

export const DISTANCE_LEVEL_CONFIG: Record<
  ShopDistanceLevel,
  { label: string; minHours: number; maxHours: number; etaText: string; shippingFee: number; freeThreshold: number }
> = {
  0: { ...DEFAULT_SHOP_LOGISTICS_SETTINGS.distanceTiers[0], etaText: formatDistanceEtaText(6, 24) },
  1: { ...DEFAULT_SHOP_LOGISTICS_SETTINGS.distanceTiers[1], etaText: formatDistanceEtaText(12, 36) },
  2: { ...DEFAULT_SHOP_LOGISTICS_SETTINGS.distanceTiers[2], etaText: formatDistanceEtaText(24, 60) },
  3: { ...DEFAULT_SHOP_LOGISTICS_SETTINGS.distanceTiers[3], etaText: formatDistanceEtaText(48, 96) },
  4: { ...DEFAULT_SHOP_LOGISTICS_SETTINGS.distanceTiers[4], etaText: formatDistanceEtaText(72, 144) },
};

const PRODUCT_SWATCH_PALETTES: Array<{ bg: string; fg: string }> = [
  { bg: "#fff7ed", fg: "#ea580c" },
  { bg: "#eef2ff", fg: "#4f46e5" },
  { bg: "#fdf2f8", fg: "#db2777" },
  { bg: "#f0fdf4", fg: "#16a34a" },
  { bg: "#ecfeff", fg: "#0891b2" },
  { bg: "#f5f3ff", fg: "#7c3aed" },
  { bg: "#fefce8", fg: "#ca8a04" },
  { bg: "#f4f4f5", fg: "#3f3f46" },
];

export function getProductSwatch(toneIdx: number, categoryId?: string): { bg: string; fg: string } {
  const cat = loadShopConfig().categories.find(c => c.id === categoryId);
  if (cat && toneIdx % 2 === 0) {
    return { bg: cat.swatchBg, fg: cat.swatchAccent };
  }
  const idx = Math.abs(Math.round(toneIdx || 0)) % PRODUCT_SWATCH_PALETTES.length;
  return PRODUCT_SWATCH_PALETTES[idx];
}

// ── 工具函数：字节统计、稳定名称哈希、事件派发 ─────────────────────────────

export function utf8Bytes(str: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(str).length;
  }
  return str.length * 2;
}

function stableHashBase36(input: string): string {
  const normalized = input.trim().toLowerCase().replace(/\s+/g, "");
  let h1 = 2166136261 >>> 0;
  let h2 = 33554467 >>> 0;
  for (let i = 0; i < normalized.length; i += 1) {
    const c = normalized.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 16777619) >>> 0;
    h2 = (Math.imul(h2, 31) + c) >>> 0;
  }
  return `${h1.toString(36)}${h2.toString(36).slice(0, 4)}`;
}

/** 按名称稳定哈希生成店铺 ID：同名店铺再次出现 ID 不变 */
export function makeStoreId(storeName: string): string {
  return `st_${stableHashBase36(storeName || "unnamed_store")}`;
}

/** 按店铺名 + 商品名稳定哈希生成商品 ID：同一件商品再次出现 ID 不变 */
export function makeProductId(storeName: string, productName: string): string {
  return `pd_${stableHashBase36(`${storeName}::${productName}`)}`;
}

/** 按规格名稳定哈希生成 SKU ID */
export function makeSkuId(productId: string, skuName: string): string {
  return `sk_${stableHashBase36(`${productId}::${skuName || "默认"}`).slice(0, 8)}`;
}

/** 生成城市 ID */
export function makeCityId(cityName: string): string {
  return `ct_${stableHashBase36(cityName || "city").slice(0, 8)}`;
}

/** 生成查询缓存键：类目 + 关键词 + 日期 */
export function makeQueryCacheKey(categoryId: string, keyword: string, dateIso = formatIsoDate(new Date())): string {
  const normCat = (categoryId || "all").trim().toLowerCase();
  const normKw = (keyword || "").trim().toLowerCase().replace(/\s+/g, " ");
  return `${normCat}|${normKw}|${dateIso.slice(0, 10)}`;
}

export function emitShopUpdated(scope?: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(SHOP_UPDATED_EVENT, { detail: { scope } }));
}

/** 统一事件派发口（order / parcel / sale） */
export function emitShopDomainEvent(
  kind: ShopDomainEventKind,
  detail: { accountId?: string; summary: string; extra?: Record<string, unknown> },
): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(SHOP_DOMAIN_EVENT, {
      detail: { kind, ...detail, at: new Date().toISOString() },
    }),
  );
}

// ── 内存缓存与防抖写盘队列 ─────────────────────────────

let configCache: ShopConfig | null = null;
let geoCache: ShopGeoStore | null = null;
let shopCacheMem: ShopCacheStore | null = null;
const accountDataCache = new Map<string, ShopAccountData>();
let cacheWriteTimer: ReturnType<typeof setTimeout> | null = null;
const accountWriteTimers = new Map<string, ReturnType<typeof setTimeout>>();

// ── 1. 配置（shop:config）与独立 API 绑定 ─────────────────────────────

function normalizeLogisticsSettings(raw?: Partial<ShopLogisticsSettings>): ShopLogisticsSettings {
  const def = DEFAULT_SHOP_LOGISTICS_SETTINGS;
  const tiers = { ...def.distanceTiers };
  if (raw?.distanceTiers && typeof raw.distanceTiers === "object") {
    for (const lvl of [0, 1, 2, 3, 4] as ShopDistanceLevel[]) {
      const t = raw.distanceTiers[lvl];
      if (!t) continue;
      const minH = Math.max(1, Math.min(240, Math.round(Number(t.minHours) || def.distanceTiers[lvl].minHours)));
      const maxH = Math.max(minH, Math.min(360, Math.round(Number(t.maxHours) || def.distanceTiers[lvl].maxHours)));
      tiers[lvl] = {
        label: (t.label || def.distanceTiers[lvl].label).trim().slice(0, 10),
        minHours: minH,
        maxHours: maxH,
        shippingFee: Math.max(0, Math.min(200, Math.round(Number(t.shippingFee ?? def.distanceTiers[lvl].shippingFee)))),
        freeThreshold: Math.max(0, Math.min(9999, Math.round(Number(t.freeThreshold ?? def.distanceTiers[lvl].freeThreshold)))),
      };
    }
  }
  const clampRate = (v: unknown, fb: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(1, Math.max(0, Number(n.toFixed(4)))) : fb;
  };
  const weatherOpt = raw?.weatherOverride;
  const validWeather = weatherOpt === "sunny" || weatherOpt === "rain" || weatherOpt === "storm" || weatherOpt === "blizzard" || weatherOpt === "typhoon"
    ? weatherOpt
    : "auto";
  return {
    distanceTiers: tiers,
    autoConfirmDays: Math.min(30, Math.max(1, Math.round(Number(raw?.autoConfirmDays) || def.autoConfirmDays))),
    anomalyRates: {
      delay: clampRate(raw?.anomalyRates?.delay, def.anomalyRates.delay),
      lost: clampRate(raw?.anomalyRates?.lost, def.anomalyRates.lost),
      damaged: clampRate(raw?.anomalyRates?.damaged, def.anomalyRates.damaged),
      rejected: clampRate(raw?.anomalyRates?.rejected, def.anomalyRates.rejected),
    },
    extremeWeatherDelayRate: clampRate(raw?.extremeWeatherDelayRate, def.extremeWeatherDelayRate),
    enableWeatherEffect: raw?.enableWeatherEffect !== false,
    weatherOverride: validWeather,
  };
}

export const DEFAULT_ECONOMY_PROMPT_BUDGET = 460;

export const DEFAULT_SHOP_PROMO_SETTINGS: ShopPromoSettings = {
  saleOverride: "auto",
};

export function buildDefaultShopConfig(): ShopConfig {
  return {
    apiBind: { mode: "follow_chat" },
    priceOutlierMinRatio: 0.25,
    priceOutlierMaxRatio: 4.0,
    categories: DEFAULT_SHOP_CATEGORIES.map(c => ({ ...c })),
    logistics: normalizeLogisticsSettings(),
    promo: { ...DEFAULT_SHOP_PROMO_SETTINGS },
    economyPromptBudget: DEFAULT_ECONOMY_PROMPT_BUDGET,
    updatedAt: new Date().toISOString(),
  };
}

export function loadShopConfig(): ShopConfig {
  if (configCache) return configCache;
  if (typeof window === "undefined") return buildDefaultShopConfig();
  const raw = kvGet(SHOP_CONFIG_KEY);
  if (!raw) {
    const def = buildDefaultShopConfig();
    configCache = def;
    return def;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<ShopConfig>;
    const def = buildDefaultShopConfig();
    const cats = Array.isArray(parsed.categories) && parsed.categories.length > 0
      ? parsed.categories
          .filter(c => c && typeof c.id === "string" && typeof c.name === "string")
          .map((c, idx) => ({
            id: c.id.trim().slice(0, 32) || `cat_${idx + 1}`,
            name: c.name.trim().slice(0, 16) || "其他",
            subtitle: (c.subtitle || "").trim().slice(0, 48),
            icon: (c.icon || "🛍️").trim().slice(0, 4),
            swatchBg: c.swatchBg || "#f4f4f5",
            swatchAccent: c.swatchAccent || "#3f3f46",
            typicalPriceRange: (Array.isArray(c.typicalPriceRange) && c.typicalPriceRange.length === 2
              ? [Math.max(1, Math.round(Number(c.typicalPriceRange[0]) || 20)), Math.max(10, Math.round(Number(c.typicalPriceRange[1]) || 3000))]
              : [20, 3000]) as [number, number],
            enabled: c.enabled !== false,
          }))
      : def.categories;
    const minRatio = Number(parsed.priceOutlierMinRatio);
    const maxRatio = Number(parsed.priceOutlierMaxRatio);
    configCache = {
      apiBind: parsed.apiBind && (parsed.apiBind.mode === "custom" || parsed.apiBind.mode === "follow_chat")
        ? parsed.apiBind
        : def.apiBind,
      priceOutlierMinRatio: Number.isFinite(minRatio) ? Math.min(0.8, Math.max(0.05, minRatio)) : def.priceOutlierMinRatio,
      priceOutlierMaxRatio: Number.isFinite(maxRatio) ? Math.min(20, Math.max(1.5, maxRatio)) : def.priceOutlierMaxRatio,
      categories: cats,
      logistics: normalizeLogisticsSettings(parsed.logistics),
      promo: parsed.promo && typeof parsed.promo.saleOverride === "string"
        ? { saleOverride: parsed.promo.saleOverride }
        : { ...DEFAULT_SHOP_PROMO_SETTINGS },
      economyPromptBudget: Math.min(900, Math.max(240, Math.round(Number(parsed.economyPromptBudget) || DEFAULT_ECONOMY_PROMPT_BUDGET))),
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : def.updatedAt,
    };
    return configCache;
  } catch {
    const def = buildDefaultShopConfig();
    configCache = def;
    return def;
  }
}

export function saveShopConfig(next: Partial<ShopConfig>): ShopConfig {
  const current = loadShopConfig();
  const merged: ShopConfig = {
    ...current,
    ...next,
    priceOutlierMinRatio: Math.min(0.8, Math.max(0.05, Number(next.priceOutlierMinRatio ?? current.priceOutlierMinRatio) || 0.25)),
    priceOutlierMaxRatio: Math.min(20, Math.max(1.5, Number(next.priceOutlierMaxRatio ?? current.priceOutlierMaxRatio) || 4.0)),
    categories: (next.categories && next.categories.length > 0 ? next.categories : current.categories).slice(0, 16),
    logistics: normalizeLogisticsSettings(next.logistics ?? current.logistics),
    promo: next.promo ?? current.promo ?? { ...DEFAULT_SHOP_PROMO_SETTINGS },
    economyPromptBudget: Math.min(900, Math.max(240, Math.round(Number(next.economyPromptBudget ?? current.economyPromptBudget) || DEFAULT_ECONOMY_PROMPT_BUDGET))),
    updatedAt: new Date().toISOString(),
  };
  configCache = merged;
  if (typeof window !== "undefined") {
    kvSet(SHOP_CONFIG_KEY, JSON.stringify(merged));
    emitShopUpdated("config");
  }
  return merged;
}

export function getEnabledShopCategories(): ShopCategoryDef[] {
  const enabled = loadShopConfig().categories.filter(c => c.enabled !== false);
  return enabled.length > 0 ? enabled : DEFAULT_SHOP_CATEGORIES;
}

/** 解析购物系统调用 AI 时使用的 ApiConfig（支持「设置 → API 设置」独立绑定） */
export function resolveShopApiConfig(): ApiConfig | null {
  const configs = loadApiConfigs();
  if (configs.length === 0) return null;
  const { apiBind } = loadShopConfig();
  if (apiBind.mode === "custom" && apiBind.apiConfigId) {
    const target = configs.find(c => c.id === apiBind.apiConfigId);
    if (target) {
      if (apiBind.modelOverride?.trim()) {
        return {
          ...target,
          defaultModel: apiBind.modelOverride.trim(),
        };
      }
      return target;
    }
  }
  const bindings = loadBindingConfig();
  const slot = resolveBinding(bindings, undefined, "chat");
  const bound = configs.find(c => c.id === slot.apiConfigId);
  return bound ?? configs.find(c => c.apiKey?.trim() || c.baseUrl?.trim()) ?? configs[0] ?? null;
}

// ── 2. 城市表（shop:geo，≤ 5KB） ─────────────────────────────

const BUILTIN_SHIPPING_CITIES: Array<{ name: string; region: string; distanceLevel: 0 | 1 | 2 | 3 | 4 }> = [
  { name: "上海", region: "华东", distanceLevel: 2 },
  { name: "杭州", region: "华东", distanceLevel: 2 },
  { name: "苏州", region: "华东", distanceLevel: 2 },
  { name: "广州", region: "华南", distanceLevel: 3 },
  { name: "深圳", region: "华南", distanceLevel: 3 },
  { name: "北京", region: "华北", distanceLevel: 3 },
  { name: "成都", region: "西南", distanceLevel: 3 },
  { name: "武汉", region: "华中", distanceLevel: 2 },
  { name: "义乌", region: "华东", distanceLevel: 2 },
  { name: "厦门", region: "华东", distanceLevel: 3 },
  { name: "西安", region: "西北", distanceLevel: 4 },
  { name: "哈尔滨", region: "东北", distanceLevel: 4 },
];

function trimGeoStoreToLimit(store: ShopGeoStore): ShopGeoStore {
  const next: ShopGeoStore = {
    ...store,
    cities: [...store.cities],
    updatedAt: new Date().toISOString(),
  };
  while (utf8Bytes(JSON.stringify(next)) > SHOP_GEO_MAX_BYTES && next.cities.length > 6) {
    // 优先保留 facing_map 与 localCityId
    const dropIdx = next.cities.findIndex(c => c.id !== next.localCityId && c.source === "fictional");
    if (dropIdx >= 0) {
      next.cities.splice(dropIdx, 1);
    } else {
      const builtinIdx = next.cities.findIndex(c => c.id !== next.localCityId && c.source === "builtin");
      if (builtinIdx >= 0) next.cities.splice(builtinIdx, 1);
      else next.cities.pop();
    }
  }
  return next;
}

export function loadShopGeo(): ShopGeoStore {
  if (geoCache) return geoCache;
  let stored: ShopGeoStore | null = null;
  if (typeof window !== "undefined") {
    const raw = kvGet(SHOP_GEO_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Partial<ShopGeoStore>;
        if (Array.isArray(parsed.cities) && parsed.cities.length > 0) {
          stored = {
            cities: parsed.cities.filter(c => c && typeof c.id === "string" && typeof c.name === "string"),
            localCityId: typeof parsed.localCityId === "string" ? parsed.localCityId : parsed.cities[0].id,
            updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
          };
        }
      } catch {
        stored = null;
      }
    }
  }

  const byName = new Map<string, ShopGeoCity>();
  if (stored) {
    for (const city of stored.cities) {
      byName.set(city.name, city);
    }
  }

  // 同步面对面地图中的已有城市（真实节点优先）
  let detectedLocalCityId = stored?.localCityId || "";
  if (typeof window !== "undefined") {
    try {
      const atlases = loadAllFacingAtlases();
      for (const atlas of atlases) {
        const rawCity = (atlas.city || "").trim().slice(0, 16);
        if (rawCity) {
          const id = makeCityId(rawCity);
          const existing = byName.get(rawCity);
          const distanceLevel: 0 | 1 | 2 | 3 | 4 = atlas.isForeign ? 4 : existing?.distanceLevel ?? (detectedLocalCityId ? 2 : 1);
          byName.set(rawCity, {
            id: existing?.id || id,
            name: rawCity,
            region: (atlas.country || (atlas.isForeign ? "海外" : "本地")).slice(0, 12),
            distanceLevel,
            source: "facing_map",
            atlasId: atlas.id,
          });
          if (!detectedLocalCityId && !atlas.isForeign) {
            detectedLocalCityId = existing?.id || id;
          }
        }
      }
    } catch {
      // ignore map sync errors
    }
  }

  // 补齐内置发货城市
  for (const b of BUILTIN_SHIPPING_CITIES) {
    if (!byName.has(b.name)) {
      byName.set(b.name, {
        id: makeCityId(b.name),
        name: b.name,
        region: b.region,
        distanceLevel: b.distanceLevel,
        source: "builtin",
      });
    }
  }

  const cities = Array.from(byName.values());
  const localCityId = detectedLocalCityId || cities[0]?.id || makeCityId("上海");
  // 若本地城市命中，标记其同城距离等级为 1
  const normalizedCities = cities.map(c =>
    c.id === localCityId ? { ...c, distanceLevel: 1 as const } : c,
  );
  const finalGeo = trimGeoStoreToLimit({
    cities: normalizedCities,
    localCityId,
    updatedAt: new Date().toISOString(),
  });
  geoCache = finalGeo;
  if (typeof window !== "undefined" && !stored) {
    kvSet(SHOP_GEO_KEY, JSON.stringify(finalGeo));
  }
  return finalGeo;
}

export function resolveOrRegisterShipCity(cityName?: string): ShopGeoCity {
  const geo = loadShopGeo();
  const clean = String(cityName ?? "")
    .replace(/[省市区县]/g, m => (m === "市" ? "" : m))
    .trim()
    .slice(0, 12);

  if (clean) {
    const exact = geo.cities.find(c => c.name === clean || clean.includes(c.name) || c.name.includes(clean));
    if (exact) return exact;
    // 未命中则作为虚构/新增发货城市写入城市表并永久缓存
    const dist = (seededInt(`geo_dist:${clean}`, 2, 4) as 2 | 3 | 4);
    const created: ShopGeoCity = {
      id: makeCityId(clean),
      name: clean,
      region: "跨区",
      distanceLevel: dist,
      source: "fictional",
    };
    const next = trimGeoStoreToLimit({
      ...geo,
      cities: [...geo.cities, created],
    });
    geoCache = next;
    if (typeof window !== "undefined") {
      kvSet(SHOP_GEO_KEY, JSON.stringify(next));
    }
    return created;
  }

  return geo.cities[seededInt(`geo_fallback:${Date.now()}`, 0, geo.cities.length - 1)] ?? geo.cities[0];
}

export function registerOrUpdateGeoCity(city: ShopGeoCity): ShopGeoCity {
  const geo = loadShopGeo();
  const existingIdx = geo.cities.findIndex(c => c.id === city.id || c.name === city.name);
  const nextCities = [...geo.cities];
  if (existingIdx >= 0) {
    nextCities[existingIdx] = { ...nextCities[existingIdx], ...city };
  } else {
    nextCities.push(city);
  }
  const next = trimGeoStoreToLimit({ ...geo, cities: nextCities });
  geoCache = next;
  if (typeof window !== "undefined") {
    kvSet(SHOP_GEO_KEY, JSON.stringify(next));
    emitShopUpdated("geo");
  }
  return city;
}

export function getCityDeliveryEstimate(shipFromCityId: string): {
  destCityName: string;
  distanceLevel: ShopDistanceLevel;
  label: string;
  etaText: string;
  shippingFee: number;
  freeThreshold: number;
} {
  const geo = loadShopGeo();
  const dest = geo.cities.find(c => c.id === geo.localCityId) ?? geo.cities[0];
  const origin = geo.cities.find(c => c.id === shipFromCityId);
  let level: ShopDistanceLevel = origin?.distanceLevel ?? 2;
  if (origin && dest && origin.id === dest.id) {
    level = 1;
  }
  const safeLevel: ShopDistanceLevel = level === 0 || level === 1 || level === 2 || level === 3 || level === 4 ? level : 2;
  const tierCfg = loadShopConfig().logistics?.distanceTiers?.[safeLevel]
    ?? DISTANCE_LEVEL_CONFIG[safeLevel]
    ?? DISTANCE_LEVEL_CONFIG[2];
  return {
    destCityName: dest?.name || "本地",
    distanceLevel: safeLevel,
    label: tierCfg.label,
    etaText: formatDistanceEtaText(tierCfg.minHours, tierCfg.maxHours),
    shippingFee: tierCfg.shippingFee,
    freeThreshold: tierCfg.freeThreshold,
  };
}

// ── 3. 全局商品缓存（shop:cache，≤ 30KB，3 天过期 + LRU 淘汰） ─────────────────────────────

const SHOP_MAX_PINNED_PRODUCTS = 40;

function createEmptyCacheStore(): ShopCacheStore {
  return {
    slots: {},
    stores: {},
    products: {},
    reviews: {},
    serviceThreads: {},
    pinnedProductIds: [],
    updatedAt: new Date().toISOString(),
  };
}

function isSlotExpired(dateIso: string, todayIso: string): boolean {
  const a = parseIsoDate(dateIso).getTime();
  const b = parseIsoDate(todayIso).getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b)) return true;
  const diffDays = Math.floor((b - a) / 86_400_000);
  return diffDays >= SHOP_CACHE_TTL_DAYS || diffDays < -1;
}

/** 清理过期槽位，并在总字节超过 30KB 时按 LRU 淘汰最久未用内容 */
function compactShopCache(store: ShopCacheStore): ShopCacheStore {
  const todayIso = formatIsoDate(new Date());
  const rawPinned = Array.isArray(store.pinnedProductIds) ? store.pinnedProductIds : [];
  const next: ShopCacheStore = {
    slots: { ...store.slots },
    stores: { ...store.stores },
    products: { ...store.products },
    reviews: { ...store.reviews },
    serviceThreads: { ...store.serviceThreads },
    pinnedProductIds: Array.from(new Set(rawPinned.filter(id => typeof id === "string" && id))).slice(-SHOP_MAX_PINNED_PRODUCTS),
    updatedAt: new Date().toISOString(),
  };

  // 1. 删除超过 3 天的查询缓存槽
  for (const [k, slot] of Object.entries(next.slots)) {
    if (!slot || isSlotExpired(slot.date, todayIso)) {
      delete next.slots[k];
    }
  }

  // 2. 客服记录条数封顶
  const threadEntries = Object.entries(next.serviceThreads)
    .sort((a, b) => (b[1].updatedAt || "").localeCompare(a[1].updatedAt || ""))
    .slice(0, SHOP_MAX_SERVICE_THREADS);
  next.serviceThreads = Object.fromEntries(
    threadEntries.map(([sid, th]) => [
      sid,
      { ...th, messages: th.messages.slice(-SHOP_MAX_SERVICE_MESSAGES_PER_STORE) },
    ]),
  );

  const pruneOrphans = () => {
    const referencedProductIds = new Set<string>();
    const referencedStoreIds = new Set<string>();
    for (const slot of Object.values(next.slots)) {
      for (const pid of slot.productIds) referencedProductIds.add(pid);
      for (const sid of slot.storeIds) referencedStoreIds.add(sid);
    }
    // 保护被分享到聊天的商品（避免 3 天后或查询槽被淘汰时点开空白）
    for (const pid of next.pinnedProductIds ?? []) {
      referencedProductIds.add(pid);
    }
    // 阶段 B4 多用户隔离：保留所有已加载账户（含多个用户与角色）购物车/收藏里引用的商品，避免切用户后被 LRU 误删
    for (const acct of accountDataCache.values()) {
      for (const ci of acct.cart) {
        referencedProductIds.add(ci.productId);
        referencedStoreIds.add(ci.storeId);
      }
      for (const fid of acct.favoriteProductIds) {
        referencedProductIds.add(fid);
      }
    }
    for (const pid of Object.keys(next.products)) {
      if (!referencedProductIds.has(pid)) {
        delete next.products[pid];
        delete next.reviews[pid];
      } else {
        const stId = next.products[pid]?.storeId;
        if (stId) referencedStoreIds.add(stId);
      }
    }
    for (const sid of Object.keys(next.stores)) {
      if (!referencedStoreIds.has(sid)) {
        delete next.stores[sid];
      }
    }
    for (const pid of Object.keys(next.reviews)) {
      if (!next.products[pid]) {
        delete next.reviews[pid];
      }
    }
  };

  pruneOrphans();

  // 3. 严格控制 shop:cache ≤ 30KB（LRU 逐步淘汰）
  let guard = 0;
  while (utf8Bytes(JSON.stringify(next)) > SHOP_CACHE_MAX_BYTES && guard < 80) {
    guard += 1;
    // 优先淘汰最久未用的评价缓存
    const reviewEntries = Object.entries(next.reviews);
    if (reviewEntries.length > 3) {
      reviewEntries.sort((a, b) => (a[1].lastUsedAt || "").localeCompare(b[1].lastUsedAt || ""));
      delete next.reviews[reviewEntries[0][0]];
      continue;
    }
    // 其次淘汰最久未用的客服记录
    const thEntries = Object.entries(next.serviceThreads);
    if (thEntries.length > 2) {
      thEntries.sort((a, b) => (a[1].updatedAt || "").localeCompare(b[1].updatedAt || ""));
      delete next.serviceThreads[thEntries[0][0]];
      continue;
    }
    // 其次淘汰最久未用的查询槽位，并清理孤立商品与店铺
    const slotEntries = Object.entries(next.slots);
    if (slotEntries.length > 1) {
      slotEntries.sort((a, b) => (a[1].lastUsedAt || "").localeCompare(b[1].lastUsedAt || ""));
      delete next.slots[slotEntries[0][0]];
      pruneOrphans();
      continue;
    }
    // 极端情况下裁剪评价和客服到最小
    if (reviewEntries.length > 0) {
      delete next.reviews[reviewEntries[0][0]];
      continue;
    }
    if (thEntries.length > 0) {
      delete next.serviceThreads[thEntries[0][0]];
      continue;
    }
    // 最后按最久未见裁剪商品（优先淘汰未加钉的商品，避免分享到聊天的商品先被踢掉）
    const prodEntries = Object.entries(next.products);
    if (prodEntries.length > 5) {
      const pinnedSet = new Set(next.pinnedProductIds ?? []);
      const unpinned = prodEntries.filter(([pid]) => !pinnedSet.has(pid));
      const pool = unpinned.length > 0 ? unpinned : prodEntries;
      pool.sort((a, b) => (a[1].lastSeenAt || "").localeCompare(b[1].lastSeenAt || ""));
      const oldestPid = pool[0][0];
      delete next.products[oldestPid];
      if (next.pinnedProductIds && next.pinnedProductIds.includes(oldestPid)) {
        next.pinnedProductIds = next.pinnedProductIds.filter(id => id !== oldestPid);
      }
      for (const slot of Object.values(next.slots)) {
        slot.productIds = slot.productIds.filter(id => id !== oldestPid);
      }
      continue;
    }
    break;
  }

  return next;
}

export function loadShopCache(): ShopCacheStore {
  if (shopCacheMem) return shopCacheMem;
  if (typeof window === "undefined") return createEmptyCacheStore();
  const raw = kvGet(SHOP_CACHE_KEY);
  if (!raw) {
    shopCacheMem = createEmptyCacheStore();
    return shopCacheMem;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<ShopCacheStore>;
    const hydrated: ShopCacheStore = {
      slots: parsed.slots && typeof parsed.slots === "object" ? parsed.slots : {},
      stores: parsed.stores && typeof parsed.stores === "object" ? parsed.stores : {},
      products: parsed.products && typeof parsed.products === "object" ? parsed.products : {},
      reviews: parsed.reviews && typeof parsed.reviews === "object" ? parsed.reviews : {},
      serviceThreads: parsed.serviceThreads && typeof parsed.serviceThreads === "object" ? parsed.serviceThreads : {},
      pinnedProductIds: Array.isArray(parsed.pinnedProductIds) ? parsed.pinnedProductIds.filter(id => typeof id === "string" && id) : [],
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    };
    shopCacheMem = compactShopCache(hydrated);
    return shopCacheMem;
  } catch {
    shopCacheMem = createEmptyCacheStore();
    return shopCacheMem;
  }
}

export function saveShopCache(
  next: ShopCacheStore,
  options?: { immediate?: boolean; silent?: boolean },
): ShopCacheStore {
  const compacted = compactShopCache(next);
  shopCacheMem = compacted;
  if (typeof window !== "undefined") {
    const serialized = JSON.stringify(compacted);
    if (cacheWriteTimer) {
      clearTimeout(cacheWriteTimer);
      cacheWriteTimer = null;
    }
    if (options?.immediate) {
      kvSet(SHOP_CACHE_KEY, serialized);
    } else {
      cacheWriteTimer = setTimeout(() => {
        cacheWriteTimer = null;
        if (shopCacheMem) kvSet(SHOP_CACHE_KEY, JSON.stringify(shopCacheMem));
      }, WRITE_DEBOUNCE_MS);
    }
    if (!options?.silent) {
      emitShopUpdated("cache");
    }
  }
  return compacted;
}

export function clearShopCache(): void {
  const empty = createEmptyCacheStore();
  saveShopCache(empty, { immediate: true });
}

/** 立即刷出购物存储防抖队列（导出/云端备份前调用，确保 600ms 窗口内变更不漏）。 */
export function flushShopStorage(): void {
  if (typeof window === "undefined") return;
  if (cacheWriteTimer) {
    clearTimeout(cacheWriteTimer);
    cacheWriteTimer = null;
    if (shopCacheMem) kvSet(SHOP_CACHE_KEY, JSON.stringify(shopCacheMem));
  }
  for (const [key, timer] of Array.from(accountWriteTimers.entries())) {
    clearTimeout(timer);
    accountWriteTimers.delete(key);
    const accountId = key.startsWith(SHOP_ACCOUNT_PREFIX) ? key.slice(SHOP_ACCOUNT_PREFIX.length) : key;
    const latest = accountDataCache.get(accountId);
    if (latest) kvSet(key, JSON.stringify(latest));
  }
}

/**
 * 安全清理 shop:cache：
 * - mode="expired"（一键瘦身）：仅清过期查询槽、孤立评价/客服与未受保护的过期商品；
 * - mode="non_protected"（自主清理缓存）：清全部查询槽、评价、客服及未受保护的商品；
 * 无论哪种模式，始终强制保留 pinnedProductIds 与外部传入的 protectedProductIds（聊天商品卡片/购物车/收藏引用）及其关联店铺。
 */
export function pruneShopCacheSafely(options: {
  mode: "expired" | "non_protected";
  protectedProductIds?: Iterable<string>;
}): { removedItems: number; freedBytes: number } {
  const current = loadShopCache();
  const beforeBytes = utf8Bytes(JSON.stringify(current));
  const protectedSet = new Set<string>(current.pinnedProductIds ?? []);
  if (options.protectedProductIds) {
    for (const id of options.protectedProductIds) {
      if (typeof id === "string" && id.trim()) protectedSet.add(id.trim());
    }
  }

  let removedItems = 0;
  const nextSlots: ShopCacheStore["slots"] = {};
  const nextProducts: ShopCacheStore["products"] = {};
  const nextStores: ShopCacheStore["stores"] = {};
  const nextReviews: ShopCacheStore["reviews"] = {};
  const nextThreads: ShopCacheStore["serviceThreads"] = {};

  if (options.mode === "expired") {
    const todayIso = formatIsoDate(new Date());
    const cutoffMs = Date.now() - SHOP_CACHE_TTL_DAYS * 86_400_000;
    const activeSlotProductIds = new Set<string>();
    for (const [key, slot] of Object.entries(current.slots)) {
      if (isSlotExpired(slot.date, todayIso)) {
        removedItems += 1;
        continue;
      }
      nextSlots[key] = slot;
      for (const pid of slot.productIds) activeSlotProductIds.add(pid);
    }
    for (const [pid, prod] of Object.entries(current.products)) {
      const lastSeenMs = Date.parse(prod.lastSeenAt || "");
      const expired = Number.isFinite(lastSeenMs) && lastSeenMs < cutoffMs;
      if (protectedSet.has(pid) || activeSlotProductIds.has(pid) || !expired) {
        nextProducts[pid] = prod;
      } else {
        removedItems += 1;
      }
    }
    for (const [pid, rev] of Object.entries(current.reviews)) {
      const usedMs = Date.parse(rev.lastUsedAt || "");
      const expired = Number.isFinite(usedMs) && usedMs < cutoffMs;
      if (nextProducts[pid] && !expired) {
        nextReviews[pid] = rev;
      } else {
        removedItems += 1;
      }
    }
    for (const [sid, thread] of Object.entries(current.serviceThreads)) {
      const updatedMs = Date.parse(thread.updatedAt || "");
      const expired = Number.isFinite(updatedMs) && updatedMs < cutoffMs;
      if (!expired) {
        nextThreads[sid] = thread;
      } else {
        removedItems += 1;
      }
    }
  } else {
    removedItems += Object.keys(current.slots).length;
    removedItems += Object.keys(current.reviews).length;
    removedItems += Object.keys(current.serviceThreads).length;
    for (const [pid, prod] of Object.entries(current.products)) {
      if (protectedSet.has(pid)) {
        nextProducts[pid] = prod;
      } else {
        removedItems += 1;
      }
    }
  }

  const keepStoreIds = new Set<string>();
  for (const prod of Object.values(nextProducts)) {
    if (prod.storeId) keepStoreIds.add(prod.storeId);
  }
  for (const sid of Object.keys(nextThreads)) keepStoreIds.add(sid);
  for (const [sid, store] of Object.entries(current.stores)) {
    if (keepStoreIds.has(sid)) {
      nextStores[sid] = store;
    } else {
      removedItems += 1;
    }
  }

  const nextPinned = (current.pinnedProductIds ?? []).filter(id => Boolean(nextProducts[id]));
  const nextCache: ShopCacheStore = {
    slots: nextSlots,
    stores: nextStores,
    products: nextProducts,
    reviews: nextReviews,
    serviceThreads: nextThreads,
    pinnedProductIds: nextPinned,
    updatedAt: new Date().toISOString(),
  };
  const saved = saveShopCache(nextCache, { immediate: true });
  const afterBytes = utf8Bytes(JSON.stringify(saved));
  return {
    removedItems,
    freedBytes: Math.max(0, beforeBytes - afterBytes),
  };
}

/**
 * 将被分享到聊天的商品固定在 shop:cache 中（刷新 lastSeenAt 并加入 pinnedProductIds，上限 40 条）。
 * 若传入 store 则一并写入店铺记录，保证后续点击卡片打开详情时数据完整。
 */
export function pinSharedShopProduct(product: ShopProduct, store?: ShopStore | null): void {
  const cache = loadShopCache();
  const nowIso = new Date().toISOString();
  const nextProduct: ShopProduct = {
    ...product,
    lastSeenAt: nowIso,
  };
  const prevPinned = Array.isArray(cache.pinnedProductIds) ? cache.pinnedProductIds : [];
  const nextPinned = [...prevPinned.filter(id => id !== product.id), product.id].slice(-SHOP_MAX_PINNED_PRODUCTS);
  const nextStores = { ...cache.stores };
  if (store && store.id) {
    nextStores[store.id] = store;
  }
  saveShopCache({
    ...cache,
    products: { ...cache.products, [product.id]: nextProduct },
    stores: nextStores,
    pinnedProductIds: nextPinned,
  });
}

/**
 * 根据聊天里携带的 ShopProductShareSnapshot，确保商品与店铺存在于 shop:cache 中（零 AI 调用）。
 * - 若缓存中已有该商品，直接返回并刷新 pin；
 * - 若缓存已被淘汰或跨设备导入，用快照字段无损重建 ShopProduct 与兜底 ShopStore 并写入缓存。
 */
export function ensureProductInShopCacheFromSnapshot(snapshot: {
  productId: string;
  storeId: string;
  storeName: string;
  categoryId: string;
  name: string;
  basePrice: number;
  price: number;
  selectedSkuId?: string;
  selectedSkuName?: string;
  skus?: ShopSku[];
  summary?: string;
  tags?: string[];
  shipFromCityId?: string;
  shipFromCityName?: string;
  rating?: number;
  icon?: string;
  toneIdx?: number;
  promoDiscount?: number;
  storeTier?: ShopStoreTier;
}): { product: ShopProduct; store: ShopStore } {
  const cache = loadShopCache();
  const nowIso = new Date().toISOString();
  const existingProduct = cache.products[snapshot.productId];
  const existingStore = cache.stores[snapshot.storeId];

  const city = resolveOrRegisterShipCity(snapshot.shipFromCityName || "上海");
  const shipFromCityId = snapshot.shipFromCityId || city.id;
  const shipFromCityName = snapshot.shipFromCityName || city.name;

  const store: ShopStore = existingStore ?? {
    id: snapshot.storeId || `store_snap_${snapshot.productId}`,
    name: snapshot.storeName || "精选好店",
    categoryId: snapshot.categoryId || "home",
    tier: snapshot.storeTier ?? "mid",
    rating: typeof snapshot.rating === "number" ? snapshot.rating : 4.8,
    fansLabel: "老客回头率高",
    shipFromCityId,
    shipFromCityName,
    styleLine: "品质甄选 · 售后无忧",
    serviceTone: "热情耐心、回复利落",
    announcement: "欢迎进店选购，支持七天无理由退换。",
    updatedAt: nowIso,
  };

  const resolvedBasePrice = Number.isFinite(snapshot.basePrice) && snapshot.basePrice > 0
    ? Math.round(snapshot.basePrice)
    : (Number.isFinite(snapshot.price) && snapshot.price > 0 ? Math.round(snapshot.price) : 99);

  const rawSkus = Array.isArray(snapshot.skus)
    ? snapshot.skus.filter((s): s is ShopSku => Boolean(s && typeof s === "object"))
    : [];
  const skus: ShopSku[] =
    rawSkus.length > 0
      ? rawSkus.map((s, idx) => ({
          id: typeof s.id === "string" && s.id ? s.id : `sku_${idx}`,
          name: typeof s.name === "string" && s.name ? s.name : "标准款",
          priceDelta: Number.isFinite(Number(s.priceDelta)) ? Math.round(Number(s.priceDelta)) : 0,
          stock: Number.isFinite(Number(s.stock)) ? Math.max(0, Math.round(Number(s.stock))) : 99,
        }))
      : [
          {
            id: snapshot.selectedSkuId || "sku_default",
            name: snapshot.selectedSkuName || "标准款",
            priceDelta: Number.isFinite(snapshot.price) && snapshot.price > 0
              ? Math.round(snapshot.price) - resolvedBasePrice
              : 0,
            stock: 99,
          },
        ];

  const product: ShopProduct = existingProduct
    ? { ...existingProduct, lastSeenAt: nowIso }
    : {
        id: snapshot.productId,
        storeId: store.id,
        storeName: store.name,
        categoryId: snapshot.categoryId || store.categoryId || "home",
        name: snapshot.name || "精选商品",
        basePrice: resolvedBasePrice,
        ...(typeof snapshot.promoDiscount === "number" ? { promoDiscount: snapshot.promoDiscount } : {}),
        skus,
        baseSales: 120,
        heat: 3,
        createdDate: formatIsoDate(new Date()),
        rating: typeof snapshot.rating === "number" ? snapshot.rating : 4.8,
        summary: snapshot.summary || "来自聊天分享的商品",
        tags: Array.isArray(snapshot.tags) ? snapshot.tags.slice(0, 3) : [],
        shipFromCityId,
        shipFromCityName,
        icon: snapshot.icon || "🛍️",
        toneIdx: typeof snapshot.toneIdx === "number" ? snapshot.toneIdx : 0,
        lastSeenAt: nowIso,
      };

  pinSharedShopProduct(product, store);
  return { product, store };
}

/** 查询 3 天内是否已有缓存槽（优先今日精确命中，其次近 3 天同类目+关键词命中） */
export function findValidQueryCacheSlot(categoryId: string, keyword: string): ShopQueryCacheSlot | null {
  const cache = loadShopCache();
  const todayIso = formatIsoDate(new Date());
  const exactKey = makeQueryCacheKey(categoryId, keyword, todayIso);
  const normCat = (categoryId || "all").trim().toLowerCase();
  const normKw = (keyword || "").trim().toLowerCase().replace(/\s+/g, " ");

  let matched = cache.slots[exactKey] ?? null;
  if (!matched) {
    // 检索近 3 天内相同 categoryId + keyword 的有效槽位
    const candidates = Object.values(cache.slots)
      .filter(slot =>
        slot.categoryId === normCat &&
        slot.keyword === normKw &&
        !isSlotExpired(slot.date, todayIso) &&
        slot.productIds.some(pid => Boolean(cache.products[pid])),
      )
      .sort((a, b) => b.date.localeCompare(a.date));
    matched = candidates[0] ?? null;
  }

  if (!matched) return null;
  // 刷新 LRU 时间戳
  const nowIso = new Date().toISOString();
  matched.lastUsedAt = nowIso;
  cache.slots[matched.key] = matched;
  saveShopCache(cache);
  return matched;
}

export function upsertGeneratedCatalogBatch(params: {
  categoryId: string;
  keyword: string;
  stores: ShopStore[];
  products: ShopProduct[];
}): ShopQueryCacheSlot {
  const cache = loadShopCache();
  const nowIso = new Date().toISOString();
  const todayIso = formatIsoDate(new Date());
  const key = makeQueryCacheKey(params.categoryId, params.keyword, todayIso);

  const nextStores = { ...cache.stores };
  for (const st of params.stores) {
    nextStores[st.id] = { ...nextStores[st.id], ...st, updatedAt: nowIso };
  }

  const nextProducts = { ...cache.products };
  for (const pd of params.products) {
    const prev = nextProducts[pd.id];
    if (prev) {
      // 同一商品再次出现：保留原有销量基准与已有 SKU 剩余库存，更新介绍/价格
      const prevStockMap = new Map(prev.skus.map(s => [s.id, s.stock]));
      nextProducts[pd.id] = {
        ...pd,
        baseSales: prev.baseSales,
        createdDate: prev.createdDate,
        skus: pd.skus.map(s => ({
          ...s,
          stock: prevStockMap.has(s.id) ? prevStockMap.get(s.id)! : s.stock,
        })),
        lastSeenAt: nowIso,
      };
    } else {
      nextProducts[pd.id] = { ...pd, lastSeenAt: nowIso };
    }
  }

  const slot: ShopQueryCacheSlot = {
    key,
    categoryId: (params.categoryId || "all").trim().toLowerCase(),
    keyword: (params.keyword || "").trim().toLowerCase().replace(/\s+/g, " "),
    date: todayIso,
    storeIds: params.stores.map(s => s.id),
    productIds: params.products.map(p => p.id),
    createdAt: nowIso,
    lastUsedAt: nowIso,
  };

  saveShopCache(
    {
      ...cache,
      slots: { ...cache.slots, [key]: slot },
      stores: nextStores,
      products: nextProducts,
    },
    { immediate: true },
  );

  // 同步刷新所有已加载账户购物车中的最新价格，支持多用户价格变动提示
  const acctIdsToSync = new Set<string>([USER_ACCOUNT_ID, ...accountDataCache.keys()]);
  for (const acctId of acctIdsToSync) {
    syncCartPricesFromCache(acctId);
  }
  return slot;
}

export function saveProductReviewsToCache(productId: string, entry: ShopReviewCacheEntry): void {
  const cache = loadShopCache();
  saveShopCache(
    {
      ...cache,
      reviews: {
        ...cache.reviews,
        [productId]: entry,
      },
    },
    { immediate: true },
  );
}

export function getCachedProductReviews(productId: string): ShopReviewCacheEntry | null {
  const cache = loadShopCache();
  const entry = cache.reviews[productId];
  if (!entry) return null;
  entry.lastUsedAt = new Date().toISOString();
  saveShopCache(cache, { silent: true });
  return entry;
}

export function getStoreServiceMessages(storeId: string): ShopServiceMessage[] {
  const cache = loadShopCache();
  return cache.serviceThreads[storeId]?.messages ?? [];
}

export function appendStoreServiceMessages(storeId: string, messages: ShopServiceMessage[]): ShopServiceMessage[] {
  const cache = loadShopCache();
  const prev = cache.serviceThreads[storeId]?.messages ?? [];
  const nextMsgs = [...prev, ...messages].slice(-SHOP_MAX_SERVICE_MESSAGES_PER_STORE);
  saveShopCache(
    {
      ...cache,
      serviceThreads: {
        ...cache.serviceThreads,
        [storeId]: {
          storeId,
          messages: nextMsgs,
          updatedAt: new Date().toISOString(),
        },
      },
    },
    { immediate: true },
  );
  return nextMsgs;
}

export function updateServiceProposalStatus(
  storeId: string,
  proposalId: string,
  status: "accepted" | "rejected" | "deferred_stage_b",
  resolutionNote?: string,
): ShopServiceMessage[] {
  const cache = loadShopCache();
  const prev = cache.serviceThreads[storeId]?.messages ?? [];
  const nextMsgs = prev.map(m =>
    m.proposal && m.proposal.id === proposalId
      ? { ...m, proposal: { ...m.proposal, status, ...(resolutionNote ? { resolutionNote } : {}) } }
      : m,
  );
  saveShopCache(
    {
      ...cache,
      serviceThreads: {
        ...cache.serviceThreads,
        [storeId]: {
          storeId,
          messages: nextMsgs,
          updatedAt: new Date().toISOString(),
        },
      },
    },
    { immediate: true },
  );
  return nextMsgs;
}

// ── 4. 价格计算、惰性销量增长、库存管理 ─────────────────────────────

export type SaleDiscountResolverFn = (product: Pick<ShopProduct, "id" | "storeId" | "promoDiscount">) => number;
let saleDiscountResolver: SaleDiscountResolverFn | null = null;

export function registerSaleDiscountResolver(fn: SaleDiscountResolverFn): void {
  saleDiscountResolver = fn;
}

/** 基准价不变，展示价 = 基准价(含规格价差) × 活动折扣 */
export function getSkuBasePrice(product: ShopProduct, sku?: ShopSku): number {
  const base = Number(product?.basePrice);
  const delta = Number(sku?.priceDelta ?? 0);
  const safeBase = Number.isFinite(base) && base > 0 ? base : 1;
  const safeDelta = Number.isFinite(delta) ? delta : 0;
  return Math.max(1, Math.round(safeBase + safeDelta));
}

export function getSkuFinalPrice(product: ShopProduct, sku?: ShopSku): number {
  const raw = getSkuBasePrice(product, sku);
  const resolved = saleDiscountResolver ? saleDiscountResolver(product) : undefined;
  const discount = typeof resolved === "number" && resolved > 0 && resolved < 1
    ? resolved
    : typeof product.promoDiscount === "number" && product.promoDiscount > 0 && product.promoDiscount < 1
      ? product.promoDiscount
      : 1;
  return Math.max(1, Math.round(raw * discount));
}

/** 惰性销量增长：AI 给初始值，之后每天按热度由代码确定性小幅增长，无轮询不写盘 */
export function getEffectiveProductSales(product: ShopProduct, now = new Date()): number {
  const todayIso = formatIsoDate(now);
  const startMs = parseIsoDate(product.createdDate || todayIso).getTime();
  const nowMs = parseIsoDate(todayIso).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(nowMs) || nowMs <= startMs) {
    return Math.max(0, Math.round(product.baseSales || 0));
  }
  const daysElapsed = Math.min(365, Math.floor((nowMs - startMs) / 86_400_000));
  const heat = Math.min(5, Math.max(1, Math.round(product.heat || 2)));
  // 每日按热度增长 1 ~ heat*6 的确定性增量
  const dailyAvg = seededInt(`sales_growth:${product.id}`, heat, heat * 6);
  return Math.max(0, Math.round(product.baseSales + daysElapsed * dailyAvg));
}

export function formatSalesLabel(sales: number): string {
  if (sales >= 10000) return `已售 ${(sales / 10000).toFixed(1)}万+`;
  if (sales >= 1000) return `已售 ${Math.floor(sales / 100) * 100}+`;
  return `已售 ${sales}`;
}

export function getProductTotalStock(product: ShopProduct): number {
  if (!product || !Array.isArray(product.skus)) return 0;
  return product.skus.reduce((sum, s) => sum + Math.max(0, Number(s?.stock) || 0), 0);
}

/** 扣减指定规格库存（供阶段 B 下单付款成功后调用，阶段 A 已内置校验） */
export function deductSkuStock(productId: string, skuId: string, quantity: number): { ok: boolean; remaining: number; error?: string } {
  const qty = Math.max(1, Math.round(quantity));
  const cache = loadShopCache();
  const product = cache.products[productId];
  if (!product) return { ok: false, remaining: 0, error: "商品不在当前缓存中。" };
  const skuIdx = product.skus.findIndex(s => s.id === skuId);
  if (skuIdx < 0) return { ok: false, remaining: 0, error: "所选规格不存在。" };
  const sku = product.skus[skuIdx];
  if (sku.stock < qty) {
    return { ok: false, remaining: sku.stock, error: sku.stock <= 0 ? "该规格已售罄缺货。" : `库存不足，仅剩 ${sku.stock} 件。` };
  }
  const nextSkus = product.skus.map((s, idx) => (idx === skuIdx ? { ...s, stock: s.stock - qty } : s));
  saveShopCache(
    {
      ...cache,
      products: {
        ...cache.products,
        [productId]: { ...product, skus: nextSkus },
      },
    },
    { immediate: true },
  );
  return { ok: true, remaining: sku.stock - qty };
}

/** 构造万事通客服的事实信息块（全部由代码计算，AI 禁止编造） */
export function buildServiceFactsForStore(store: ShopStore, product?: ShopProduct): ShopServiceFacts {
  const est = getCityDeliveryEstimate(store.shipFromCityId);
  const shippingFeeText = est.shippingFee === 0
    ? "同区免运费"
    : `基础运费 ¥${est.shippingFee}，满 ¥${est.freeThreshold} 包邮`;
  const returnPolicyText = store.tier === "luxury"
    ? "支持 7 天签收后售后申请（需保留防伪封签与完整礼盒）；质量/物流异常包邮退换，无理由退货运费自理。"
    : "发货前随时免费取消全额退款；签收后 7 天内可申请售后，质量或物流问题优先通过，无理由退货运费自理。";

  return {
    storeName: store.name,
    storeTierLabel: STORE_TIER_LABELS[store.tier],
    shipFromCity: store.shipFromCityName,
    destCity: est.destCityName,
    distanceLevelLabel: est.label,
    estimatedDeliveryText: est.etaText,
    shippingFeeText,
    returnPolicyText,
    ...(product
      ? {
          productContext: {
            name: product.name,
            price: getSkuFinalPrice(product, product.skus[0]),
            skuSummary: product.skus.map(s => `${s.name}(¥${getSkuFinalPrice(product, s)}/余${s.stock})`).join("、"),
            stockSummary: getProductTotalStock(product) > 0 ? `总库存 ${getProductTotalStock(product)} 件` : "当前缺货",
          },
        }
      : {}),
  };
}

// ── 5. 账户购物数据（shop:<账户id>，≤ 10KB，购物车上限 30 条） ─────────────────────────────

function accountStorageKey(accountId: string): string {
  return `${SHOP_ACCOUNT_PREFIX}${accountId}`;
}

function createEmptyShopAccountData(accountId: string): ShopAccountData {
  return {
    accountId,
    cart: [],
    favoriteProductIds: [],
    orders: [],
    monthlySummaries: [],
    addresses: [],
    myReviews: [],
    recentEvents: [],
    browsingHistory: [],
    payForMeRequests: [],
    syncedScheduleIds: [],
    coupons: [],
    storeVips: [],
    updatedAt: new Date().toISOString(),
  };
}

function archiveOverflowOrdersToSummaries(
  orders: ShopOrder[],
  existingSummaries: ShopMonthlySummary[],
  maxHotOrders = 50,
): { kept: ShopOrder[]; summaries: ShopMonthlySummary[] } {
  if (orders.length <= maxHotOrders) {
    return { kept: orders, summaries: existingSummaries };
  }
  const kept = orders.slice(0, maxHotOrders);
  const overflow = orders.slice(maxHotOrders);
  const byMonth = new Map<string, ShopMonthlySummary>();
  for (const s of existingSummaries) {
    byMonth.set(s.month, { ...s, byCategory: { ...s.byCategory } });
  }
  for (const ord of overflow) {
    const month = (ord.createdAt || "").slice(0, 7) || formatIsoDate(new Date()).slice(0, 7);
    const bucket = byMonth.get(month) ?? { month, orderCount: 0, totalSpent: 0, byCategory: {} };
    bucket.orderCount += 1;
    if (ord.status !== "canceled" && ord.status !== "refunded") {
      bucket.totalSpent += ord.paidAmount || 0;
    }
    const cat = ord.items[0]?.categoryId || "other";
    bucket.byCategory[cat] = (bucket.byCategory[cat] || 0) + 1;
    byMonth.set(month, bucket);
  }
  const summaries = Array.from(byMonth.values())
    .sort((a, b) => b.month.localeCompare(a.month))
    .slice(0, 12);
  return { kept, summaries };
}

function compactShopAccountData(data: ShopAccountData): ShopAccountData {
  const archived = archiveOverflowOrdersToSummaries(
    Array.isArray(data.orders) ? data.orders : [],
    Array.isArray(data.monthlySummaries) ? data.monthlySummaries : [],
    50,
  );
  const maxFav = data.accountId.startsWith("char:") ? SHOP_MAX_CHAR_FAVORITES : SHOP_MAX_FAVORITES;
  const next: ShopAccountData = {
    ...data,
    cart: data.cart.slice(0, SHOP_MAX_CART_ITEMS),
    favoriteProductIds: [...new Set(data.favoriteProductIds)].slice(0, maxFav),
    orders: archived.kept,
    monthlySummaries: archived.summaries,
    addresses: Array.isArray(data.addresses) ? data.addresses.slice(0, 10) : [],
    myReviews: Array.isArray(data.myReviews) ? data.myReviews.slice(0, 20) : [],
    recentEvents: Array.isArray(data.recentEvents) ? data.recentEvents.slice(0, 6) : [],
    browsingHistory: Array.isArray(data.browsingHistory) ? data.browsingHistory.slice(0, SHOP_MAX_CHAR_BROWSING) : [],
    payForMeRequests: Array.isArray(data.payForMeRequests) ? data.payForMeRequests.slice(0, SHOP_MAX_PAY_FOR_ME) : [],
    syncedScheduleIds: Array.isArray(data.syncedScheduleIds)
      ? Array.from(new Set(data.syncedScheduleIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0))).slice(-120)
      : [],
    coupons: Array.isArray(data.coupons)
      ? (data.coupons as ShopCoupon[])
          .filter(c => c && typeof c.id === "string" && c.status !== "expired" && c.expiresDate >= formatIsoDate(new Date()))
          .slice(0, 30)
      : [],
    claimedSaleIds: Array.isArray(data.claimedSaleIds) ? data.claimedSaleIds.slice(-12) : [],
    lastNotifiedSaleId: typeof data.lastNotifiedSaleId === "string" ? data.lastNotifiedSaleId : undefined,
    storeVips: Array.isArray(data.storeVips) ? data.storeVips.slice(0, SHOP_MAX_STORE_VIPS) : [],
    updatedAt: new Date().toISOString(),
  };

  let guard = 0;
  while (utf8Bytes(JSON.stringify(next)) > SHOP_ACCOUNT_MAX_BYTES && guard < 60) {
    guard += 1;
    if (next.browsingHistory.length > 10) {
      next.browsingHistory.pop();
      continue;
    }
    // 1. 优先压缩更早已完成/已取消订单的冗余时间线详情
    const oldCompletedIdx = (() => {
      for (let i = next.orders.length - 1; i >= 0; i -= 1) {
        if (next.orders[i].timeline.length > 2 && ["completed", "canceled", "refunded"].includes(next.orders[i].status)) {
          return i;
        }
      }
      return -1;
    })();
    if (oldCompletedIdx >= 0) {
      const ord = next.orders[oldCompletedIdx];
      next.orders[oldCompletedIdx] = {
        ...ord,
        timeline: [ord.timeline[0], ord.timeline[ord.timeline.length - 1]].filter(Boolean),
      };
      continue;
    }
    if (next.myReviews.length > 6) {
      next.myReviews.pop();
      continue;
    }
    if (next.favoriteProductIds.length > 10) {
      next.favoriteProductIds.pop();
      continue;
    }
    if (next.browsingHistory.length > 4) {
      next.browsingHistory.pop();
      continue;
    }
    // 2. 将最老的订单并入月度汇总以严格守住 10KB 红线
    if (next.orders.length > 6) {
      const shrink = archiveOverflowOrdersToSummaries(next.orders, next.monthlySummaries, next.orders.length - 2);
      next.orders = shrink.kept;
      next.monthlySummaries = shrink.summaries;
      continue;
    }
    if (next.cart.length > 15) {
      next.cart.pop();
      continue;
    }
    break;
  }
  return next;
}

export function loadShopAccountData(accountId: string = USER_ACCOUNT_ID): ShopAccountData {
  const storageId = resolveStorageAccountId(accountId);
  const cached = accountDataCache.get(storageId);
  if (cached) return cached;
  if (typeof window === "undefined") return createEmptyShopAccountData(storageId);
  const raw = kvGet(accountStorageKey(storageId));
  if (!raw) {
    const empty = createEmptyShopAccountData(storageId);
    accountDataCache.set(storageId, empty);
    return empty;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<ShopAccountData>;
    const hydrated: ShopAccountData = {
      accountId: storageId,
      cart: Array.isArray(parsed.cart) ? parsed.cart : [],
      favoriteProductIds: Array.isArray(parsed.favoriteProductIds) ? parsed.favoriteProductIds : [],
      orders: Array.isArray(parsed.orders) ? (parsed.orders as ShopOrder[]) : [],
      monthlySummaries: Array.isArray(parsed.monthlySummaries) ? parsed.monthlySummaries : [],
      addresses: Array.isArray(parsed.addresses) ? parsed.addresses : [],
      myReviews: Array.isArray(parsed.myReviews) ? parsed.myReviews : [],
      recentEvents: Array.isArray(parsed.recentEvents) ? parsed.recentEvents : [],
      browsingHistory: Array.isArray(parsed.browsingHistory) ? parsed.browsingHistory : [],
      payForMeRequests: Array.isArray(parsed.payForMeRequests) ? parsed.payForMeRequests : [],
      lastHabitShopDate: typeof parsed.lastHabitShopDate === "string" ? parsed.lastHabitShopDate : undefined,
      syncedScheduleIds: Array.isArray(parsed.syncedScheduleIds) ? parsed.syncedScheduleIds : [],
      coupons: Array.isArray(parsed.coupons) ? (parsed.coupons as ShopCoupon[]) : [],
      claimedSaleIds: Array.isArray(parsed.claimedSaleIds) ? parsed.claimedSaleIds : [],
      lastNotifiedSaleId: typeof parsed.lastNotifiedSaleId === "string" ? parsed.lastNotifiedSaleId : undefined,
      storeVips: Array.isArray(parsed.storeVips) ? (parsed.storeVips as ShopStoreVipRecord[]) : [],
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    };
    const compacted = compactShopAccountData(hydrated);
    accountDataCache.set(storageId, compacted);
    return compacted;
  } catch {
    const empty = createEmptyShopAccountData(storageId);
    accountDataCache.set(storageId, empty);
    return empty;
  }
}

export function saveShopAccountData(data: ShopAccountData, options?: { immediate?: boolean }): ShopAccountData {
  const storageId = resolveStorageAccountId(data.accountId);
  const compacted = compactShopAccountData({ ...data, accountId: storageId });
  accountDataCache.set(compacted.accountId, compacted);
  if (typeof window !== "undefined") {
    const key = accountStorageKey(compacted.accountId);
    const prevTimer = accountWriteTimers.get(key);
    if (prevTimer) {
      clearTimeout(prevTimer);
      accountWriteTimers.delete(key);
    }
    if (options?.immediate) {
      kvSet(key, JSON.stringify(compacted));
    } else {
      const timer = setTimeout(() => {
        accountWriteTimers.delete(key);
        const latest = accountDataCache.get(compacted.accountId);
        if (latest) kvSet(key, JSON.stringify(latest));
      }, WRITE_DEBOUNCE_MS);
      accountWriteTimers.set(key, timer);
    }
    emitShopUpdated(`account:${compacted.accountId}`);
  }
  return compacted;
}

export function addItemToShopCart(
  product: ShopProduct,
  sku: ShopSku,
  quantity = 1,
  accountId: string = USER_ACCOUNT_ID,
): { ok: boolean; error?: string; account: ShopAccountData } {
  const account = loadShopAccountData(accountId);
  const qty = Math.max(1, Math.round(quantity));
  if (sku.stock <= 0) {
    return { ok: false, error: "该规格已售罄缺货，无法加入购物车。", account };
  }
  const key = `${product.id}::${sku.id}`;
  const unitPrice = getSkuFinalPrice(product, sku);
  const existing = account.cart.find(c => c.key === key);

  if (existing) {
    const nextQty = existing.quantity + qty;
    if (nextQty > sku.stock) {
      return { ok: false, error: `库存仅剩 ${sku.stock} 件，无法继续加购。`, account };
    }
    const nextCart = account.cart.map(c =>
      c.key === key ? { ...c, quantity: nextQty, currentUnitPrice: unitPrice } : c,
    );
    return { ok: true, account: saveShopAccountData({ ...account, cart: nextCart }, { immediate: true }) };
  }

  if (account.cart.length >= SHOP_MAX_CART_ITEMS) {
    return { ok: false, error: `购物车已达上限（最多 ${SHOP_MAX_CART_ITEMS} 条），请先清理部分商品。`, account };
  }
  if (qty > sku.stock) {
    return { ok: false, error: `库存仅剩 ${sku.stock} 件。`, account };
  }

  const newItem: ShopCartItem = {
    key,
    productId: product.id,
    skuId: sku.id,
    storeId: product.storeId,
    storeName: product.storeName,
    categoryId: product.categoryId,
    productName: product.name,
    skuName: sku.name,
    icon: product.icon,
    toneIdx: product.toneIdx,
    addedUnitPrice: unitPrice,
    currentUnitPrice: unitPrice,
    quantity: qty,
    shipFromCityName: product.shipFromCityName,
    addedAt: new Date().toISOString(),
  };
  return {
    ok: true,
    account: saveShopAccountData({ ...account, cart: [newItem, ...account.cart] }, { immediate: true }),
  };
}

export function updateShopCartQuantity(
  cartKey: string,
  delta: number,
  accountId: string = USER_ACCOUNT_ID,
): { ok: boolean; error?: string; account: ShopAccountData } {
  const account = loadShopAccountData(accountId);
  const target = account.cart.find(c => c.key === cartKey);
  if (!target) return { ok: false, error: "购物车条目不存在。", account };

  const nextQty = target.quantity + delta;
  if (nextQty <= 0) {
    const nextCart = account.cart.filter(c => c.key !== cartKey);
    return { ok: true, account: saveShopAccountData({ ...account, cart: nextCart }, { immediate: true }) };
  }

  // 若商品仍在缓存，校验最大库存
  const cache = loadShopCache();
  const prod = cache.products[target.productId];
  const sku = prod?.skus.find(s => s.id === target.skuId);
  if (sku && nextQty > sku.stock) {
    return { ok: false, error: `库存不足，该规格最多可购 ${sku.stock} 件。`, account };
  }

  const nextCart = account.cart.map(c =>
    c.key === cartKey
      ? {
          ...c,
          quantity: nextQty,
          currentUnitPrice: prod && sku ? getSkuFinalPrice(prod, sku) : c.currentUnitPrice,
        }
      : c,
  );
  return { ok: true, account: saveShopAccountData({ ...account, cart: nextCart }, { immediate: true }) };
}

export function removeShopCartItem(cartKey: string, accountId: string = USER_ACCOUNT_ID): ShopAccountData {
  const account = loadShopAccountData(accountId);
  return saveShopAccountData(
    { ...account, cart: account.cart.filter(c => c.key !== cartKey) },
    { immediate: true },
  );
}

export function syncCartPricesFromCache(accountId: string = USER_ACCOUNT_ID): ShopAccountData {
  const account = loadShopAccountData(accountId);
  if (account.cart.length === 0) return account;
  const cache = loadShopCache();
  let changed = false;
  const nextCart = account.cart.map(item => {
    const prod = cache.products[item.productId];
    const sku = prod?.skus.find(s => s.id === item.skuId);
    if (!prod || !sku) return item;
    const latestPrice = getSkuFinalPrice(prod, sku);
    if (latestPrice !== item.currentUnitPrice) {
      changed = true;
      return { ...item, currentUnitPrice: latestPrice };
    }
    return item;
  });
  return changed ? saveShopAccountData({ ...account, cart: nextCart }) : account;
}

export function toggleFavoriteProduct(productId: string, accountId: string = USER_ACCOUNT_ID): ShopAccountData {
  const account = loadShopAccountData(accountId);
  const exists = account.favoriteProductIds.includes(productId);
  const nextIds = exists
    ? account.favoriteProductIds.filter(id => id !== productId)
    : [productId, ...account.favoriteProductIds].slice(0, SHOP_MAX_FAVORITES);
  return saveShopAccountData({ ...account, favoriteProductIds: nextIds }, { immediate: true });
}

// ── 6. 首页推荐位（纯本地：只读缓存 + 生活状态，绝不调 AI） ─────────────────────────────

export type ShopLocalRecommendation = {
  reasonTag: string;
  products: ShopProduct[];
};

const TIER_AFFINITY_MAP: Record<WealthTierTag, ShopStoreTier[]> = {
  tight: ["budget", "mid"],
  modest: ["budget", "mid"],
  comfortable: ["mid", "budget", "premium"],
  affluent: ["premium", "mid", "luxury"],
  wealthy: ["luxury", "premium"],
};

/** 基于缓存商品 + 用户账户阶层 + 角色生活状态生成本地推荐位（零 AI 调用） */
export function buildLocalHomeRecommendations(limit = 10): ShopLocalRecommendation {
  const cache = loadShopCache();
  const allProducts = Object.values(cache.products).filter(p => getProductTotalStock(p) > 0);
  if (allProducts.length === 0) {
    return { reasonTag: "点开任意类目或搜索即可逛店", products: [] };
  }

  const userHot = loadAccountHot(USER_ACCOUNT_ID);
  const preferredTiers = userHot ? TIER_AFFINITY_MAP[userHot.tierTag] : ["mid", "budget"];

  // 读取生活状态线索（例如当前时间段/活跃角色状态关键词）
  const now = new Date();
  const hour = now.getHours();
  let lifeHintCategory = "";
  let reasonTag = "根据近期浏览与消费习惯推荐";

  if (hour >= 22 || hour < 6) {
    lifeHintCategory = "home";
    reasonTag = "夜深了 · 居家与放松好物";
  } else if (hour >= 11 && hour <= 14) {
    lifeHintCategory = "food";
    reasonTag = "午间补给 · 轻食饮品精选";
  }

  try {
    const chars = loadCharacters();
    for (const ch of chars.slice(0, 3)) {
      const life = loadCharacterLifeState(ch.id);
      const { status } = resolveEffectiveCurrentStatus(life, now);
      const text = `${status?.activity || ""} ${status?.location || ""}`;
      if (!text.trim()) continue;
      if (/运动|健身|跑步|球|徒步|露营/.test(text)) {
        lifeHintCategory = "sports";
        reasonTag = `结合生活状态（${status?.activity?.slice(0, 8) || "运动"}）推荐`;
        break;
      }
      if (/咖啡|吃|餐|甜品|超市|饿|做饭/.test(text)) {
        lifeHintCategory = "food";
        reasonTag = `结合生活状态（${status?.activity?.slice(0, 8) || "美食"}）推荐`;
        break;
      }
      if (/书|学习|写|画|办公|加班|电脑/.test(text)) {
        lifeHintCategory = "digital";
        reasonTag = `结合生活状态（${status?.activity?.slice(0, 8) || "办公学习"}）推荐`;
        break;
      }
      if (/约会|逛街|聚会|纪念|礼物/.test(text)) {
        lifeHintCategory = "luxury_gift";
        reasonTag = `结合生活状态（${status?.activity?.slice(0, 8) || "出行礼赠"}）推荐`;
        break;
      }
    }
  } catch {
    // ignore life state lookup error
  }

  const scored = allProducts.map(product => {
    const store = cache.stores[product.storeId];
    let score = product.rating * 10 + Math.min(20, product.heat * 3);
    if (store && preferredTiers.includes(store.tier)) {
      score += preferredTiers[0] === store.tier ? 18 : 10;
    }
    if (lifeHintCategory && product.categoryId === lifeHintCategory) {
      score += 24;
    }
    return { product, score };
  });

  scored.sort((a, b) => b.score - a.score || b.product.lastSeenAt.localeCompare(a.product.lastSeenAt));
  return {
    reasonTag,
    products: scored.slice(0, limit).map(s => s.product),
  };
}

/** 统计存储体积（用于设置弹窗查看性能红线状态） */
export function getShopStorageStats(accountId: string = USER_ACCOUNT_ID): {
  cacheBytes: number;
  cacheMaxBytes: number;
  geoBytes: number;
  geoMaxBytes: number;
  accountBytes: number;
  accountMaxBytes: number;
  storeCount: number;
  productCount: number;
  slotCount: number;
  reviewCount: number;
} {
  const cache = loadShopCache();
  const geo = loadShopGeo();
  const account = loadShopAccountData(accountId);
  return {
    cacheBytes: utf8Bytes(JSON.stringify(cache)),
    cacheMaxBytes: SHOP_CACHE_MAX_BYTES,
    geoBytes: utf8Bytes(JSON.stringify(geo)),
    geoMaxBytes: SHOP_GEO_MAX_BYTES,
    accountBytes: utf8Bytes(JSON.stringify(account)),
    accountMaxBytes: SHOP_ACCOUNT_MAX_BYTES,
    storeCount: Object.keys(cache.stores).length,
    productCount: Object.keys(cache.products).length,
    slotCount: Object.keys(cache.slots).length,
    reviewCount: Object.keys(cache.reviews).length,
  };
}

// ── 6. 店铺 VIP / 会员机制（上限 12 家，零 AI 调用，联动邮箱推送与查手机短信） ─────────────

export const SHOP_VIP_TIER_LABELS: Record<ShopStoreVipTier, string> = {
  silver: "银卡 VIP",
  gold: "金卡 VIP",
  black: "黑卡 VIP",
};

function computeShopVipTier(totalSpent: number, totalOrders: number): ShopStoreVipTier {
  if (totalSpent >= 3800 || totalOrders >= 8) return "black";
  if (totalSpent >= 1200 || totalOrders >= 4) return "gold";
  return "silver";
}

export function listShopStoreVips(accountId: string = USER_ACCOUNT_ID): ShopStoreVipRecord[] {
  const data = loadShopAccountData(accountId);
  return Array.isArray(data.storeVips) ? data.storeVips : [];
}

/** 用户手动在店铺页加入 VIP 会员 */
export function joinShopStoreVip(
  store: Pick<ShopStore, "id" | "name" | "tier" | "categoryId">,
  accountId: string = USER_ACCOUNT_ID,
): ShopStoreVipRecord {
  const data = loadShopAccountData(accountId);
  const current = Array.isArray(data.storeVips) ? data.storeVips : [];
  const existing = current.find(v => v.storeId === store.id);
  if (existing) return existing;

  const matchingOrders = data.orders.filter(
    o => o.storeId === store.id && !["canceled", "refunded"].includes(o.status),
  );
  const totalOrders = matchingOrders.length;
  const totalSpent = matchingOrders.reduce((s, o) => s + (o.paidAmount || 0), 0);
  const record: ShopStoreVipRecord = {
    storeId: store.id,
    storeName: store.name.slice(0, 28),
    storeTier: store.tier,
    categoryId: store.categoryId,
    vipTier: computeShopVipTier(totalSpent, totalOrders),
    totalOrders,
    totalSpent,
    joinedAt: new Date().toISOString(),
    source: "manual",
  };
  saveShopAccountData(
    {
      ...data,
      storeVips: [record, ...current].slice(0, SHOP_MAX_STORE_VIPS),
    },
    { immediate: true },
  );
  emitShopUpdated("vip");
  emitShopDomainEvent("sale", {
    accountId,
    summary: `成为「${record.storeName}」${SHOP_VIP_TIER_LABELS[record.vipTier]}`,
    extra: { kind: "vip_joined", storeId: record.storeId, storeName: record.storeName, vipTier: record.vipTier },
  });
  return record;
}

/** 下单后累计店铺消费，达到门槛（累计 ≥ 2 单或 ≥ ¥300，或高端/奢侈店首单）自动晋升店铺 VIP */
export function recordShopStoreOrderForVip(params: {
  accountId: string;
  storeId: string;
  storeName: string;
  categoryId: string;
  paidAmount: number;
  storeTier?: ShopStoreTier;
}): ShopStoreVipRecord | null {
  const data = loadShopAccountData(params.accountId);
  const cacheStore = loadShopCache().stores[params.storeId];
  const storeTier: ShopStoreTier = params.storeTier ?? cacheStore?.tier ?? "mid";
  const current = Array.isArray(data.storeVips) ? [...data.storeVips] : [];
  const idx = current.findIndex(v => v.storeId === params.storeId);

  if (idx >= 0) {
    const prev = current[idx];
    const totalOrders = prev.totalOrders + 1;
    const totalSpent = prev.totalSpent + Math.max(0, Math.round(params.paidAmount || 0));
    const nextRec: ShopStoreVipRecord = {
      ...prev,
      totalOrders,
      totalSpent,
      vipTier: computeShopVipTier(totalSpent, totalOrders),
    };
    current.splice(idx, 1);
    current.unshift(nextRec);
    saveShopAccountData({ ...data, storeVips: current.slice(0, SHOP_MAX_STORE_VIPS) });
    return nextRec;
  }

  // 统计该账户在该店所有有效订单（含本次刚落盘的订单）
  const matchingOrders = data.orders.filter(
    o => o.storeId === params.storeId && !["canceled", "refunded"].includes(o.status),
  );
  const totalOrders = Math.max(1, matchingOrders.length);
  const totalSpent = matchingOrders.reduce((s, o) => s + (o.paidAmount || 0), 0);
  const qualifies =
    totalOrders >= 2 ||
    totalSpent >= 300 ||
    storeTier === "luxury" ||
    (storeTier === "premium" && totalSpent >= 180);
  if (!qualifies) return null;

  const created: ShopStoreVipRecord = {
    storeId: params.storeId,
    storeName: params.storeName.slice(0, 28),
    storeTier,
    categoryId: params.categoryId,
    vipTier: computeShopVipTier(totalSpent, totalOrders),
    totalOrders,
    totalSpent,
    joinedAt: new Date().toISOString(),
    source: "auto_spend",
  };
  saveShopAccountData({
    ...data,
    storeVips: [created, ...current].slice(0, SHOP_MAX_STORE_VIPS),
  });
  emitShopUpdated("vip");
  return created;
}

export function markShopStoreVipPushed(accountId: string, storeId: string, dateIso: string): void {
  const data = loadShopAccountData(accountId);
  const current = Array.isArray(data.storeVips) ? data.storeVips : [];
  if (!current.some(v => v.storeId === storeId)) return;
  const next = current.map(v => (v.storeId === storeId ? { ...v, lastPushDate: dateIso.slice(0, 10) } : v));
  saveShopAccountData({ ...data, storeVips: next });
}
