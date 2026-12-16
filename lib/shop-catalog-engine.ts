// lib/shop-catalog-engine.ts
// 购物系统阶段 A AI 引擎：按需类目/搜索 JSON 生成（≤10件）、价格离群钳回校验、先分布后文案评价生成、万事通客服

import { formatIsoDate } from "./calendar-utils";
import { seededInt, seededRandom } from "./account-storage";
import { previewMessagesForApi, sendLLMRequest } from "./chat-engine";
import type { LLMMessage } from "./llm-prompt-assembler";
import {
  STORE_TIER_LABELS,
  STORE_TIER_PRICE_MULTIPLIER,
  appendStoreServiceMessages,
  buildServiceFactsForStore,
  findValidQueryCacheSlot,
  getCachedProductReviews,
  getEnabledShopCategories,
  getSkuFinalPrice,
  getStoreServiceMessages,
  loadShopCache,
  loadShopConfig,
  loadShopGeo,
  makeProductId,
  makeSkuId,
  makeStoreId,
  resolveOrRegisterShipCity,
  resolveShopApiConfig,
  saveProductReviewsToCache,
  upsertGeneratedCatalogBatch,
} from "./shop-storage";
import type {
  ShopCategoryDef,
  ShopProduct,
  ShopReview,
  ShopReviewSentiment,
  ShopServiceMessage,
  ShopServiceProposal,
  ShopSku,
  ShopStore,
  ShopStoreTier,
} from "./shop-types";

const MAX_PRODUCTS_PER_BATCH = 10;

// ── 工具：JSON 提取、文本清洗、中位数与离群钳回 ─────────────────────────────

function cleanStr(val: unknown, maxLen: number, fallback = ""): string {
  const s = String(val ?? "")
    .replace(/\u0000/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return (s || fallback).slice(0, maxLen);
}

function clampFloat(val: unknown, min: number, max: number, fallback: number, digits = 1): number {
  const n = typeof val === "number" ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Number(Math.min(max, Math.max(min, n)).toFixed(digits));
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  const n = typeof val === "number" ? val : Number(String(val ?? "").replace(/[¥￥元,\s]/g, ""));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = raw
    .replace(/^\s*```(?:json)?/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  if (!cleaned) return null;
  try {
    const direct = JSON.parse(cleaned);
    if (direct && typeof direct === "object" && !Array.isArray(direct)) {
      return direct as Record<string, unknown>;
    }
  } catch {
    // try substring
  }
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const sub = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
      if (sub && typeof sub === "object" && !Array.isArray(sub)) {
        return sub as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function normalizeStoreTier(raw: unknown): ShopStoreTier {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "budget" || s.includes("平价") || s.includes("实惠")) return "budget";
  if (s === "premium" || s.includes("高端") || s.includes("轻奢")) return "premium";
  if (s === "luxury" || s.includes("奢侈") || s.includes("顶奢")) return "luxury";
  return "mid";
}

function medianOf(nums: number[]): number | null {
  if (nums.length === 0) return null;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/**
 * 价格校验与离群钳回（代码硬防线）：
 * 1. 必须是正整数；
 * 2. 结合类目参考范围 × 店铺档次倍率钳制极端离谱值；
 * 3. 若同类缓存已有样本（≥3件），再按可配置阈值 [priceOutlierMinRatio, priceOutlierMaxRatio] 钳回边界。
 */
export function validateAndClampProductPrice(params: {
  rawPrice: unknown;
  category: ShopCategoryDef;
  tier: ShopStoreTier;
  cachedPeerPrices: number[];
  outlierMinRatio: number;
  outlierMaxRatio: number;
}): { price: number; clamped: boolean } {
  const [catMin, catMax] = params.category.typicalPriceRange;
  const [tierLowMult, tierHighMult] = STORE_TIER_PRICE_MULTIPLIER[params.tier];

  // 类目 × 档次的合理硬边界
  const tierFloor = Math.max(1, Math.round(catMin * tierLowMult));
  const tierCeil = Math.max(tierFloor + 20, Math.round(Math.min(200000, catMax * Math.min(tierHighMult, 4))));

  const parsed = Number(String(params.rawPrice ?? "").replace(/[¥￥元,\s]/g, ""));
  let price: number;
  let clamped = false;

  if (!Number.isFinite(parsed) || parsed < 1) {
    // 非法/负数/非数字：回退到该档次合理中位价
    price = Math.max(1, Math.round((tierFloor + Math.min(tierCeil, tierFloor * 4)) / 2));
    clamped = true;
  } else {
    price = Math.max(1, Math.round(parsed));
  }

  if (price < tierFloor) {
    price = tierFloor;
    clamped = true;
  } else if (price > tierCeil) {
    price = tierCeil;
    clamped = true;
  }

  // 与同类同档次（或同类）缓存中位价比较离群阈值
  if (params.cachedPeerPrices.length >= 3) {
    const med = medianOf(params.cachedPeerPrices);
    if (med && med > 0) {
      const minAllowed = Math.max(tierFloor, Math.round(med * params.outlierMinRatio));
      const maxAllowed = Math.min(tierCeil, Math.max(minAllowed + 10, Math.round(med * params.outlierMaxRatio)));
      if (price < minAllowed) {
        price = minAllowed;
        clamped = true;
      } else if (price > maxAllowed) {
        price = maxAllowed;
        clamped = true;
      }
    }
  }

  return { price: Math.max(1, Math.round(price)), clamped };
}

function validateAndNormalizeSkus(rawSkus: unknown, productId: string, basePrice: number): ShopSku[] {
  const list = Array.isArray(rawSkus) ? rawSkus : [];
  const seen = new Set<string>();
  const normalized: ShopSku[] = [];

  const maxNegDelta = -Math.floor(basePrice * 0.4);
  const maxPosDelta = Math.max(40, Math.round(basePrice * 2.2));

  for (let i = 0; i < list.length && normalized.length < 5; i += 1) {
    const item = list[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const name = cleanStr(rec.name ?? rec.label, 24);
    if (!name) continue;
    const skuId = makeSkuId(productId, name);
    if (seen.has(skuId)) continue;
    seen.add(skuId);

    let delta = clampInt(rec.priceDelta ?? rec.delta, maxNegDelta, maxPosDelta, 0);
    if (basePrice + delta < 1) {
      delta = 1 - basePrice;
    }
    const defaultStock = seededInt(`sku_stock:${skuId}`, 6, 85);
    const rawStock = rec.stock;
    const stock = rawStock === undefined || rawStock === null || rawStock === ""
      ? defaultStock
      : clampInt(rawStock, 0, 999, defaultStock);

    normalized.push({ id: skuId, name, priceDelta: delta, stock });
  }

  if (normalized.length === 0) {
    const defId = makeSkuId(productId, "标准款");
    normalized.push({
      id: defId,
      name: "标准款",
      priceDelta: 0,
      stock: seededInt(`sku_stock:${defId}`, 12, 90),
    });
  }
  return normalized;
}

// ── 1. 商品与店铺按需生成（类目浏览 / 搜索） ─────────────────────────────

export type ShopCatalogFetchResult = {
  stores: ShopStore[];
  products: ShopProduct[];
  fromCache: boolean;
  offlineFallback?: boolean;
  clampedPriceCount?: number;
  error?: string;
};

export function buildCatalogGenerationPrompt(params: {
  category?: ShopCategoryDef | null;
  keyword?: string;
}): string {
  const geo = loadShopGeo();
  const sampleCities = geo.cities.slice(0, 10).map(c => c.name).join("、");
  const isSearch = Boolean(params.keyword?.trim());
  const scopeText = isSearch
    ? `用户正在搜索关键词「${params.keyword!.trim()}」${params.category ? `（限定在类目「${params.category.name}」内）` : ""}。`
    : `用户正在浏览类目「${params.category?.name || "精选"}」（${params.category?.subtitle || ""}）。`;

  return [
    "你是一个真实感电商平台的商品与店铺文案生成器。",
    scopeText,
    "",
    "硬性要求：",
    "1. 只输出一个合法 JSON 对象，禁止 Markdown 代码块、解释或多余文字。",
    "2. 生成 2 到 4 家风格各异的店铺，每家店 2 到 4 件商品，所有商品总数严格控制在 6 到 10 件之间（绝对不要超过 10 件）。",
    "3. 店铺档次 tier 只能取以下 4 个英文枚举之一：budget（平价）、mid（中端）、premium（高端）、luxury（奢侈）。请按档次合理给出商品基准价（正整数人民币）。",
    `4. 发货城市 shipFromCity 请优先从以下城市中选择：${sampleCities}（也可按商品产地填写真实常见城市名）。`,
    "5. 每件商品给出 2 到 3 个合理规格 skus（含规格名 name、相对基准价的整数价差 priceDelta、有限库存 stock）。",
    "6. 店铺和商品文案要像真实网店，克制自然，不要出现角色/剧情/旁白/系统提示词痕迹。",
    "",
    "输出 JSON 结构：",
    "{",
    '  "stores": [',
    "    {",
    '      "name": "店铺名称（简洁有品牌感）",',
    '      "tier": "budget|mid|premium|luxury",',
    '      "rating": 4.8,',
    '      "fansLabel": "1.6万粉丝 · 3年老店",',
    '      "shipFromCity": "杭州",',
    '      "styleLine": "一句话店铺风格",',
    '      "serviceTone": "客服说话语气特点（供后续客服扮演）",',
    '      "announcement": "简短店铺公告（如发货时效或满减说明）",',
    '      "products": [',
    "        {",
    '          "name": "具体商品名称",',
    '          "basePrice": 189,',
    '          "skus": [',
    '            { "name": "规格1", "priceDelta": 0, "stock": 42 },',
    '            { "name": "规格2", "priceDelta": 30, "stock": 18 }',
    "          ],",
    '          "baseSales": 320,',
    '          "heat": 3,',
    '          "rating": 4.7,',
    '          "summary": "60字以内的材质、用途与卖点简介",',
    '          "tags": ["标签1", "标签2"],',
    '          "icon": "🎧"',
    "        }",
    "      ]",
    "    }",
    "  ]",
    "}",
  ].join("\n");
}

function collectFallbackCachedProducts(categoryId: string, keyword: string): { stores: ShopStore[]; products: ShopProduct[] } {
  const cache = loadShopCache();
  const normKw = keyword.trim().toLowerCase();
  const matched = Object.values(cache.products).filter(p => {
    const catOk = !categoryId || categoryId === "all" || p.categoryId === categoryId;
    if (!catOk) return false;
    if (!normKw) return true;
    const hay = `${p.name} ${p.storeName} ${p.summary} ${p.tags.join(" ")}`.toLowerCase();
    return hay.includes(normKw);
  });
  const storeIds = new Set(matched.map(p => p.storeId));
  const stores = Array.from(storeIds)
    .map(id => cache.stores[id])
    .filter((s): s is ShopStore => Boolean(s));
  return { stores, products: matched };
}

export async function fetchShopCatalogForQuery(params: {
  categoryId: string;
  keyword?: string;
  forceRefresh?: boolean;
}): Promise<ShopCatalogFetchResult> {
  const categories = getEnabledShopCategories();
  const normCatId = (params.categoryId || "all").trim();
  const normKw = (params.keyword || "").trim();
  const targetCat = categories.find(c => c.id === normCatId) ?? null;

  // 1. 优先命中 3 天内缓存（重复点开同类目/同搜索不重复调 AI）
  if (!params.forceRefresh) {
    const hitSlot = findValidQueryCacheSlot(normCatId, normKw);
    if (hitSlot) {
      const cache = loadShopCache();
      const products = hitSlot.productIds
        .map(id => cache.products[id])
        .filter((p): p is ShopProduct => Boolean(p));
      const storeIds = new Set([...hitSlot.storeIds, ...products.map(p => p.storeId)]);
      const stores = Array.from(storeIds)
        .map(id => cache.stores[id])
        .filter((s): s is ShopStore => Boolean(s));
      if (products.length > 0) {
        return { stores, products, fromCache: true };
      }
    }
  }

  // 2. 断网或无 API 配置：展示可用本地缓存或友好提示
  const isOffline = typeof navigator !== "undefined" && navigator.onLine === false;
  const apiConfig = resolveShopApiConfig();
  if (isOffline || !apiConfig) {
    const fallback = collectFallbackCachedProducts(normCatId, normKw);
    if (fallback.products.length > 0) {
      return {
        ...fallback,
        fromCache: true,
        offlineFallback: true,
        error: isOffline ? "当前处于离线状态，已为你展示本地缓存商品。" : "未配置可用 API，已展示本地缓存商品。",
      };
    }
    return {
      stores: [],
      products: [],
      fromCache: false,
      offlineFallback: true,
      error: isOffline
        ? "当前没有网络连接且该类目暂无本地缓存，请联网后再逛。"
        : "未找到可用的 AI 接口配置，请先在「设置 → API 设置」或购物设置中配置接口。",
    };
  }

  // 3. 调用 AI 生成 JSON
  const prompt = buildCatalogGenerationPrompt({ category: targetCat, keyword: normKw });
  try {
    const raw = await sendLLMRequest(
      apiConfig,
      null,
      [{ role: "user", content: prompt }],
      [],
      { characterName: "购物商城" },
      { skipOutputRegex: true, appId: normKw ? "shopping_search" : "shopping" },
    );

    const parsed = extractJsonObject(raw);
    if (!parsed || !Array.isArray(parsed.stores) || parsed.stores.length === 0) {
      const fallback = collectFallbackCachedProducts(normCatId, normKw);
      return {
        ...fallback,
        fromCache: fallback.products.length > 0,
        error: "AI 返回的商品数据格式异常，已被校验拦截，请稍后重试。",
      };
    }

    const config = loadShopConfig();
    const existingCache = loadShopCache();
    const todayIso = formatIsoDate(new Date());
    const nowIso = new Date().toISOString();

    const stores: ShopStore[] = [];
    const products: ShopProduct[] = [];
    const seenStoreIds = new Set<string>();
    const seenProductIds = new Set<string>();
    let clampedPriceCount = 0;

    // 收集同类缓存基准价用于离群检测
    const cachedPeerPricesByCat = new Map<string, number[]>();
    for (const p of Object.values(existingCache.products)) {
      const arr = cachedPeerPricesByCat.get(p.categoryId) ?? [];
      arr.push(p.basePrice);
      cachedPeerPricesByCat.set(p.categoryId, arr);
    }

    const fallbackCat = targetCat ?? categories[0];

    for (let sIdx = 0; sIdx < parsed.stores.length && products.length < MAX_PRODUCTS_PER_BATCH; sIdx += 1) {
      const rawStore = parsed.stores[sIdx];
      if (!rawStore || typeof rawStore !== "object") continue;
      const sRec = rawStore as Record<string, unknown>;
      const storeName = cleanStr(sRec.name, 26);
      if (!storeName) continue;

      const storeId = makeStoreId(storeName);
      const tier = normalizeStoreTier(sRec.tier);
      const city = resolveOrRegisterShipCity(cleanStr(sRec.shipFromCity ?? sRec.city, 16));
      const storeCat = targetCat ?? categories[seededInt(`store_cat:${storeId}`, 0, categories.length - 1)] ?? fallbackCat;

      const store: ShopStore = {
        id: storeId,
        name: storeName,
        categoryId: storeCat.id,
        tier,
        rating: clampFloat(sRec.rating, 3.6, 5.0, 4.7, 1),
        fansLabel: cleanStr(sRec.fansLabel, 24, `${seededInt(`fans:${storeId}`, 2, 95)}00+ 粉丝`),
        shipFromCityId: city.id,
        shipFromCityName: city.name,
        styleLine: cleanStr(sRec.styleLine, 42, `${STORE_TIER_LABELS[tier]}风格店铺`),
        serviceTone: cleanStr(sRec.serviceTone, 56, "礼貌耐心、回复利落、不推销"),
        announcement: cleanStr(sRec.announcement, 80, "现货 48 小时内发出，支持签收后 7 天售后咨询。"),
        updatedAt: nowIso,
      };

      const rawProducts = Array.isArray(sRec.products) ? sRec.products : [];
      const storeProducts: ShopProduct[] = [];

      for (let pIdx = 0; pIdx < rawProducts.length && products.length + storeProducts.length < MAX_PRODUCTS_PER_BATCH; pIdx += 1) {
        const rawProd = rawProducts[pIdx];
        if (!rawProd || typeof rawProd !== "object") continue;
        const pRec = rawProd as Record<string, unknown>;
        const productName = cleanStr(pRec.name ?? pRec.title, 36);
        if (!productName) continue;

        const productId = makeProductId(storeName, productName);
        if (seenProductIds.has(productId)) continue;
        seenProductIds.add(productId);

        const peerPrices = cachedPeerPricesByCat.get(storeCat.id) ?? [];
        const priceCheck = validateAndClampProductPrice({
          rawPrice: pRec.basePrice ?? pRec.price,
          category: storeCat,
          tier,
          cachedPeerPrices: peerPrices,
          outlierMinRatio: config.priceOutlierMinRatio,
          outlierMaxRatio: config.priceOutlierMaxRatio,
        });
        if (priceCheck.clamped) clampedPriceCount += 1;

        const skus = validateAndNormalizeSkus(pRec.skus, productId, priceCheck.price);
        const baseSales = clampInt(pRec.baseSales ?? pRec.sales, 0, 50000, seededInt(`sales:${productId}`, 18, 980));
        const heat = clampInt(pRec.heat, 1, 5, seededInt(`heat:${productId}`, 1, 5));
        const tags = Array.isArray(pRec.tags)
          ? pRec.tags.map(t => cleanStr(t, 10)).filter(Boolean).slice(0, 3)
          : [STORE_TIER_LABELS[tier]];

        const prod: ShopProduct = {
          id: productId,
          storeId,
          storeName,
          categoryId: storeCat.id,
          name: productName,
          basePrice: priceCheck.price,
          skus,
          baseSales,
          heat,
          createdDate: todayIso,
          rating: clampFloat(pRec.rating, 3.5, 5.0, store.rating, 1),
          summary: cleanStr(pRec.summary ?? pRec.description, 100, `${storeName}精选${productName}`),
          tags: tags.length > 0 ? tags : [storeCat.name],
          shipFromCityId: city.id,
          shipFromCityName: city.name,
          icon: cleanStr(pRec.icon, 4, storeCat.icon),
          toneIdx: seededInt(`tone:${productId}`, 0, 7),
          lastSeenAt: nowIso,
        };
        storeProducts.push(prod);
      }

      if (storeProducts.length > 0) {
        if (!seenStoreIds.has(storeId)) {
          seenStoreIds.add(storeId);
          stores.push(store);
        }
        products.push(...storeProducts);
      }
    }

    if (products.length === 0) {
      const fallback = collectFallbackCachedProducts(normCatId, normKw);
      return {
        ...fallback,
        fromCache: fallback.products.length > 0,
        error: "AI 未返回符合校验规则的有效商品，已拦截异常数据。",
      };
    }

    upsertGeneratedCatalogBatch({
      categoryId: normCatId,
      keyword: normKw,
      stores,
      products,
    });

    return {
      stores,
      products,
      fromCache: false,
      clampedPriceCount,
    };
  } catch (err) {
    const fallback = collectFallbackCachedProducts(normCatId, normKw);
    return {
      ...fallback,
      fromCache: fallback.products.length > 0,
      offlineFallback: true,
      error: err instanceof Error ? `请求失败：${err.message}` : "商品加载失败，请检查网络或 API 配置。",
    };
  }
}

// ── 2. 商品评价按需生成（代码先给评分分布，AI 按分布写文案，缓存） ─────────────────────────────

type ReviewSkeleton = {
  index: number;
  rating: 1 | 2 | 3 | 4 | 5;
  sentiment: ShopReviewSentiment;
  skuName: string;
  wantFollowUp: boolean;
  negativeFocus?: string;
  dateLabel: string;
};

const NEGATIVE_FOCUS_POOL = [
  "实物与详情页有轻微色差",
  "外包装盒在运输途中压扁了一角",
  "发货和物流中转速度偏慢",
  "细节做工或线头略显一般",
  "尺寸/容量比预想的略小一点",
];

function buildReviewSkeletons(product: ShopProduct): ReviewSkeleton[] {
  const count = seededInt(`rev_cnt:${product.id}`, 5, 8);
  const rating = product.rating;
  // 按商品评分决定好评/中评/差评配比，确保评价文字与评分吻合
  let negCount = rating >= 4.7 ? 1 : rating >= 4.2 ? 1 : 2;
  let neuCount = rating >= 4.8 ? 1 : 2;
  if (count - negCount - neuCount < 2) {
    neuCount = 1;
    negCount = 1;
  }
  const posCount = Math.max(2, count - negCount - neuCount);

  const sentiments: Array<{ sentiment: ShopReviewSentiment; rating: 1 | 2 | 3 | 4 | 5 }> = [];
  for (let i = 0; i < posCount; i += 1) {
    sentiments.push({ sentiment: "positive", rating: i === 0 ? 5 : (seededRandom(`rev_r:${product.id}:${i}`) > 0.25 ? 5 : 4) });
  }
  for (let i = 0; i < neuCount; i += 1) {
    sentiments.push({ sentiment: "neutral", rating: 3 });
  }
  for (let i = 0; i < negCount; i += 1) {
    sentiments.push({ sentiment: "negative", rating: seededRandom(`rev_nr:${product.id}:${i}`) > 0.45 ? 2 : 1 });
  }

  return sentiments.slice(0, count).map((item, idx) => {
    const sku = product.skus[idx % product.skus.length];
    const daysAgo = seededInt(`rev_day:${product.id}:${idx}`, 1, 45);
    const dateLabel = daysAgo <= 1 ? "昨天" : daysAgo <= 7 ? `${daysAgo}天前` : `${daysAgo}天前`;
    return {
      index: idx + 1,
      rating: item.rating,
      sentiment: item.sentiment,
      skuName: sku?.name || "标准款",
      wantFollowUp: idx === 0 || (item.sentiment === "negative" && idx === sentiments.length - 1),
      negativeFocus: item.sentiment === "negative"
        ? NEGATIVE_FOCUS_POOL[seededInt(`rev_neg:${product.id}:${idx}`, 0, NEGATIVE_FOCUS_POOL.length - 1)]
        : undefined,
      dateLabel,
    };
  });
}

function buildFallbackReviewContent(sk: ReviewSkeleton, product: ShopProduct): { buyerName: string; content: string; followUp?: string } {
  const names = ["林*念", "周*安", "m*o", "陈*汐", "小*同学", "阿*日常", "江*远", "白*茶"];
  const buyerName = names[(sk.index - 1) % names.length];
  if (sk.sentiment === "positive") {
    return {
      buyerName,
      content: `${product.name}（${sk.skuName}）实物和描述基本一致，手感与包装都挺稳妥，日常用着顺手。`,
      followUp: sk.wantFollowUp ? "用了一周多来追评，目前没有明显问题，回购意愿不错。" : undefined,
    };
  }
  if (sk.sentiment === "neutral") {
    return {
      buyerName,
      content: `整体中规中矩，${sk.skuName}够用，性价比一般但也没踩雷，看个人需求吧。`,
    };
  }
  return {
    buyerName,
    content: `${sk.negativeFocus || "外包装有轻微压痕"}，虽然不影响核心使用，但拆箱体验扣分了。`,
    followUp: sk.wantFollowUp ? "联系客服反馈后态度还算客气，希望后续发货包装再严实些。" : undefined,
  };
}

export async function fetchProductReviews(
  product: ShopProduct,
  store?: ShopStore,
): Promise<{ reviews: ShopReview[]; fromCache: boolean; error?: string }> {
  const cached = getCachedProductReviews(product.id);
  if (cached && cached.reviews.length > 0) {
    return { reviews: cached.reviews, fromCache: true };
  }

  const skeletons = buildReviewSkeletons(product);
  const isOffline = typeof navigator !== "undefined" && navigator.onLine === false;
  const apiConfig = resolveShopApiConfig();

  if (isOffline || !apiConfig) {
    return {
      reviews: [],
      fromCache: false,
      error: isOffline ? "当前离线且暂无该商品评价缓存。" : "未配置 AI 接口，暂时无法生成商品评价。",
    };
  }

  const prompt = [
    "你是电商商品真实买家评价生成器。请严格按照下面代码预先给定的评分分布骨架，为该商品生成买家评价。",
    `商品：${product.name}（店铺：${store?.name || product.storeName}，参考价：¥${product.basePrice}，简介：${product.summary}）`,
    "",
    "评分分布骨架（必须严格按 index、rating、sentiment 对应输出，不能擅自篡改星级）：",
    JSON.stringify(
      skeletons.map(s => ({
        index: s.index,
        rating: s.rating,
        sentiment: s.sentiment,
        skuName: s.skuName,
        wantFollowUp: s.wantFollowUp,
        ...(s.negativeFocus ? { negativeFocus: s.negativeFocus } : {}),
      })),
    ),
    "",
    "要求：",
    "1. 只输出合法 JSON 对象，禁止 Markdown 代码块或多余说明。",
    "2. 评价文字必须与对应星级吻合：好评具体不浮夸，中评客观提优缺点，差评围绕色差/包装/物流慢/细节等真实体验吐槽，不要无脑骂人。",
    "3. wantFollowUp=true 时给出简短自然的追评 followUp，否则留空字符串。",
    "4. buyerName 用常见脱敏网名（如「林*晚」「k*9」「吃瓜*」）。",
    "",
    '输出格式：{ "reviews": [ { "index": 1, "buyerName": "...", "content": "...", "followUp": "" } ] }',
  ].join("\n");

  try {
    const raw = await sendLLMRequest(
      apiConfig,
      null,
      [{ role: "user", content: prompt }],
      [],
      { characterName: "商品评价" },
      { skipOutputRegex: true, appId: "shopping_reviews" },
    );
    const parsed = extractJsonObject(raw);
    const rawList = Array.isArray(parsed?.reviews) ? parsed.reviews : [];
    const byIndex = new Map<number, Record<string, unknown>>();
    rawList.forEach((item, idx) => {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        const key = clampInt(rec.index, 1, skeletons.length, idx + 1);
        byIndex.set(key, rec);
      }
    });

    const reviews: ShopReview[] = skeletons.map(sk => {
      const matched = byIndex.get(sk.index);
      const fb = buildFallbackReviewContent(sk, product);
      const content = cleanStr(matched?.content, 110, fb.content);
      const followUp = sk.wantFollowUp ? cleanStr(matched?.followUp, 70, fb.followUp || "") : "";
      return {
        id: `rv_${product.id}_${sk.index}`,
        buyerName: cleanStr(matched?.buyerName, 14, fb.buyerName),
        rating: sk.rating,
        sentiment: sk.sentiment,
        skuName: sk.skuName,
        content,
        ...(followUp ? { followUp } : {}),
        dateLabel: sk.dateLabel,
      };
    });

    const nowIso = new Date().toISOString();
    saveProductReviewsToCache(product.id, {
      productId: product.id,
      reviews,
      generatedAt: nowIso,
      lastUsedAt: nowIso,
    });
    return { reviews, fromCache: false };
  } catch (err) {
    return {
      reviews: [],
      fromCache: false,
      error: err instanceof Error ? `评价加载失败：${err.message}` : "评价加载失败，请重试。",
    };
  }
}

// ── 3. 万事通客服（共用模板 + 店铺语气 + 代码注入事实 + 仅可提议退款/改地址） ─────────────────────────────

export async function sendShopServiceMessage(params: {
  store: ShopStore;
  userText: string;
  product?: ShopProduct;
}): Promise<{ messages: ShopServiceMessage[]; error?: string }> {
  const trimmed = cleanStr(params.userText, 240);
  if (!trimmed) {
    return { messages: getStoreServiceMessages(params.store.id), error: "请输入咨询内容。" };
  }

  const nowIso = new Date().toISOString();
  const userMsg: ShopServiceMessage = {
    id: `svc_u_${Date.now().toString(36)}`,
    role: "user",
    text: trimmed,
    createdAt: nowIso,
  };

  const history = getStoreServiceMessages(params.store.id);
  const facts = buildServiceFactsForStore(params.store, params.product);
  const apiConfig = resolveShopApiConfig();
  const isOffline = typeof navigator !== "undefined" && navigator.onLine === false;

  if (isOffline || !apiConfig) {
    const saved = appendStoreServiceMessages(params.store.id, [
      userMsg,
      {
        id: `svc_a_${Date.now().toString(36)}`,
        role: "agent",
        text: isOffline
          ? `当前离线，先为你提供本店固定说明：发货地 ${facts.shipFromCity}，${facts.estimatedDeliveryText}，${facts.shippingFeeText}。${facts.returnPolicyText}`
          : `暂未配置 AI 接口，无法实时对话。本店固定说明：发货地 ${facts.shipFromCity}，${facts.estimatedDeliveryText}，${facts.shippingFeeText}。`,
        createdAt: new Date().toISOString(),
      },
    ]);
    return { messages: saved, error: isOffline ? "当前离线，已返回店铺基础事实说明。" : "未配置 AI 接口。" };
  }

  const recentLines = history
    .slice(-6)
    .map(m => `${m.role === "user" ? "买家" : "客服"}：${m.text}`)
    .join("\n");

  const systemPrompt = [
    "你是电商平台的「万事通客服」统一模板，正在扮演下面这家店铺的客服接待买家。",
    `【店铺名】${facts.storeName}（${facts.storeTierLabel}）`,
    `【店铺风格】${params.store.styleLine}`,
    `【店铺公告】${params.store.announcement}`,
    `【必须遵守的客服语气】${params.store.serviceTone}`,
    "",
    "【代码提供的客观事实（严禁擅自编造或篡改以下信息）】",
    `- 发货地：${facts.shipFromCity} → 买家默认城市：${facts.destCity}（${facts.distanceLevelLabel}）`,
    `- 预计送达：${facts.estimatedDeliveryText}`,
    `- 运费规则：${facts.shippingFeeText}`,
    `- 退换售后政策：${facts.returnPolicyText}`,
    ...(facts.productContext
      ? [
          `- 当前咨询商品：${facts.productContext.name}（起售价 ¥${facts.productContext.price}，${facts.productContext.stockSummary}）`,
          `- 可选规格与库存：${facts.productContext.skuSummary}`,
        ]
      : []),
    "",
    "【权限限制】",
    "- 你只能回答咨询；如果买家明确要求“退款/取消订单”或“修改收货地址”，你绝不能直接宣称已完成，只能在 proposal 字段中提出提议，由系统代码校验执行。",
    "- 输出严格为单个 JSON 对象，禁止 Markdown 代码块：",
    '{ "reply": "客服回复文案（80字以内，符合本店客服语气）", "proposal": null | { "action": "refund" | "change_address", "summary": "简短提议说明", "reason": "原因", "suggestedAddress": "仅改地址时填写" } }',
  ].join("\n");

  const userPayload = recentLines
    ? `最近对话：\n${recentLines}\n\n买家新消息：${trimmed}`
    : `买家消息：${trimmed}`;

  try {
    const raw = await sendLLMRequest(
      apiConfig,
      null,
      [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPayload },
      ],
      [],
      { characterName: `${params.store.name}客服` },
      { skipOutputRegex: true, appId: "shopping_service" },
    );

    const parsed = extractJsonObject(raw);
    const replyText = cleanStr(parsed?.reply ?? raw, 260, "您好，这边已收到您的问题，请稍后再试。");

    let proposal: ShopServiceProposal | undefined;
    if (parsed?.proposal && typeof parsed.proposal === "object") {
      const pRec = parsed.proposal as Record<string, unknown>;
      const action = pRec.action === "refund" || pRec.action === "change_address" ? pRec.action : null;
      if (action) {
        proposal = {
          id: `svc_prop_${Date.now().toString(36)}`,
          action,
          summary: cleanStr(pRec.summary, 48, action === "refund" ? "提议发起售后退款" : "提议修改收货地址"),
          reason: cleanStr(pRec.reason, 60) || undefined,
          suggestedAddress: action === "change_address" ? cleanStr(pRec.suggestedAddress, 60) || undefined : undefined,
          status: "pending",
          createdAt: new Date().toISOString(),
        };
      }
    }

    const agentMsg: ShopServiceMessage = {
      id: `svc_a_${Date.now().toString(36)}`,
      role: "agent",
      text: replyText,
      createdAt: new Date().toISOString(),
      ...(proposal ? { proposal } : {}),
    };
    const saved = appendStoreServiceMessages(params.store.id, [userMsg, agentMsg]);
    return { messages: saved };
  } catch (err) {
    const saved = appendStoreServiceMessages(params.store.id, [
      userMsg,
      {
        id: `svc_a_${Date.now().toString(36)}`,
        role: "agent",
        text: "抱歉，当前网络波动导致客服回复失败，您可以稍后再发一次。",
        createdAt: new Date().toISOString(),
      },
    ]);
    return {
      messages: saved,
      error: err instanceof Error ? err.message : "客服连接失败",
    };
  }
}

/** 供调试面板预览阶段 A 新版商城 JSON Prompt */
export function previewNewShopPromptPayload(
  mode: "catalog" | "search",
  params?: { query?: string; categoryId?: string },
): { messages: LLMMessage[]; characterName: string; model: string; presetName: string } {
  const apiConfig = resolveShopApiConfig();
  if (!apiConfig) throw new Error("未找到可用的 API 配置");
  const categories = getEnabledShopCategories();
  const cat = categories.find(c => c.id === params?.categoryId) ?? categories[0];
  const prompt = buildCatalogGenerationPrompt(
    mode === "search"
      ? { category: null, keyword: params?.query?.trim() || "礼物" }
      : { category: cat, keyword: "" },
  );
  const messages: LLMMessage[] = [
    {
      role: "user",
      content: prompt,
      _debugMeta: { marker: mode === "search" ? "shopping_search_v2" : "shopping_catalog_v2" },
    },
  ];
  const modelName = apiConfig.defaultModel || "默认模型";
  return {
    messages: previewMessagesForApi(apiConfig, null, messages),
    characterName: mode === "search" ? "购物搜索(阶段A)" : "购物类目(阶段A)",
    model: modelName,
    presetName: "(无预设)",
  };
}
