// lib/shop-types.ts
// 购物系统核心类型定义（阶段 A：商品、店铺、评价、客服、购物车、城市表、缓存与体积守卫）

export type ShopStoreTier = "budget" | "mid" | "premium" | "luxury";

export type ShopDomainEventKind = "order" | "parcel" | "sale";

/** 固定可配置类目（AI 不可增删） */
export type ShopCategoryDef = {
  id: string;
  name: string;
  subtitle: string;
  /** 类目图标（纯符号/emoji，不生成图片） */
  icon: string;
  /** 色块背景（性能红线：用色块占位，不加载大图） */
  swatchBg: string;
  swatchAccent: string;
  /** 合理基准价参考范围（元，正整数），供价格离群校验使用 */
  typicalPriceRange: [number, number];
  enabled?: boolean;
};

/** 城市表条目（shop:geo，≤ 5KB） */
export type ShopGeoCity = {
  id: string;
  name: string;
  /** 所属区域/省份/国家，虚构城市也可标注虚构区域 */
  region: string;
  /** 与主城/本地城市的距离等级：0同区 1同城 2邻近城市 3跨区域 4远程 */
  distanceLevel: 0 | 1 | 2 | 3 | 4;
  /** 来源：facing_map=同步自面对面地图, builtin=预置发货地, fictional=虚构城市 */
  source: "facing_map" | "builtin" | "fictional";
  /** 若来自面对面地图，关联 atlasId */
  atlasId?: string;
};

export type ShopGeoStore = {
  cities: ShopGeoCity[];
  /** 本地默认收货城市（优先从面对面地图主城解析） */
  localCityId: string;
  updatedAt: string;
};

/** 店铺数据结构（ID 按名称稳定哈希） */
export type ShopStore = {
  id: string;
  name: string;
  categoryId: string;
  tier: ShopStoreTier;
  /** 店铺评分 3.5 ~ 5.0 */
  rating: number;
  /** 粉丝感文案或基数（如 "1.2万粉丝" / "老客回头率高"） */
  fansLabel: string;
  /** 发货地（引用 shop:geo 中的城市） */
  shipFromCityId: string;
  shipFromCityName: string;
  /** 店铺风格一句话 */
  styleLine: string;
  /** 客服语气（供万事通客服模板扮演） */
  serviceTone: string;
  /** 店铺公告 */
  announcement: string;
  updatedAt: string;
};

/** 商品规格 */
export type ShopSku = {
  id: string;
  name: string;
  /** 相对商品基准价的价差（整数，可负但基准价+价差必须 ≥ 1） */
  priceDelta: number;
  /** 有限库存（非负整数；0 表示售罄缺货） */
  stock: number;
};

/** 商品数据结构（ID 按店铺+名称稳定哈希） */
export type ShopProduct = {
  id: string;
  storeId: string;
  storeName: string;
  categoryId: string;
  name: string;
  /** 基准价（正整数，元） */
  basePrice: number;
  /** 预留大促折扣系数（1 表示无折扣，阶段 D 写入） */
  promoDiscount?: number;
  /** 规格列表（至少 1 个） */
  skus: ShopSku[];
  /** AI 给出的初始销量基数 */
  baseSales: number;
  /** 热度系数 1~5（用于代码惰性计算每日小幅销量增长） */
  heat: number;
  /** 创建日期 YYYY-MM-DD（惰性销量增长锚点） */
  createdDate: string;
  /** 评分 3.5 ~ 5.0 */
  rating: number;
  /** 简短商品介绍 */
  summary: string;
  /** 标签（最多 3 个短词） */
  tags: string[];
  /** 发货地（引用城市表） */
  shipFromCityId: string;
  shipFromCityName: string;
  /** 占位图标与色块索引 */
  icon: string;
  toneIdx: number;
  lastSeenAt: string;
};

export type ShopReviewSentiment = "positive" | "neutral" | "negative";

export type ShopReview = {
  id: string;
  buyerName: string;
  rating: 1 | 2 | 3 | 4 | 5;
  sentiment: ShopReviewSentiment;
  skuName: string;
  content: string;
  /** 可选追评 */
  followUp?: string;
  dateLabel: string;
};

export type ShopReviewCacheEntry = {
  productId: string;
  reviews: ShopReview[];
  generatedAt: string;
  lastUsedAt: string;
};

/** 类目 / 搜索查询缓存槽（键：categoryId|keyword|YYYY-MM-DD，保留 3 天） */
export type ShopQueryCacheSlot = {
  key: string;
  categoryId: string;
  keyword: string;
  date: string;
  storeIds: string[];
  productIds: string[];
  createdAt: string;
  lastUsedAt: string;
};

/** 客服提议（客服只能提议退款或改地址，由代码校验执行） */
export type ShopServiceProposal = {
  id: string;
  action: "refund" | "change_address";
  summary: string;
  reason?: string;
  suggestedAddress?: string;
  status: "pending" | "accepted" | "rejected" | "deferred_stage_b";
  createdAt: string;
};

export type ShopServiceMessage = {
  id: string;
  role: "user" | "agent";
  text: string;
  createdAt: string;
  proposal?: ShopServiceProposal;
};

export type ShopServiceThread = {
  storeId: string;
  messages: ShopServiceMessage[];
  updatedAt: string;
};

/** 全局商品缓存（shop:cache，严格 ≤ 30KB，LRU 淘汰最久未用） */
export type ShopCacheStore = {
  slots: Record<string, ShopQueryCacheSlot>;
  stores: Record<string, ShopStore>;
  products: Record<string, ShopProduct>;
  reviews: Record<string, ShopReviewCacheEntry>;
  /** 客服聊天记录（每店只留最近 10 条，也受总大小守卫约束） */
  serviceThreads: Record<string, ShopServiceThread>;
  updatedAt: string;
};

/** 购物车条目（上限 30 条） */
export type ShopCartItem = {
  key: string; // `${productId}::${skuId}`
  productId: string;
  skuId: string;
  storeId: string;
  storeName: string;
  categoryId: string;
  productName: string;
  skuName: string;
  icon: string;
  toneIdx: number;
  /** 加入购物车时的单价（用于大促或调价后提示涨价/降价） */
  addedUnitPrice: number;
  /** 最近一次已知当前单价 */
  currentUnitPrice: number;
  quantity: number;
  shipFromCityName: string;
  addedAt: string;
};

/** 账户级购物数据（shop:<账户id>，严格 ≤ 10KB；阶段 A 承载购物车与收藏，预留阶段 B/D 字段） */
export type ShopAccountData = {
  accountId: string;
  cart: ShopCartItem[];
  favoriteProductIds: string[];
  /** 阶段 B 预留：订单（热存 ≤ 50 单） */
  orders: unknown[];
  /** 阶段 B 预留：地址簿（≤ 10 条） */
  addresses: unknown[];
  /** 阶段 D 预留：优惠券（≤ 30 张） */
  coupons: unknown[];
  updatedAt: string;
};

/** 购物系统独立 API 与规则配置（shop:config） */
export type ShopApiBindConfig = {
  mode: "follow_chat" | "custom";
  apiConfigId?: string;
  modelOverride?: string;
};

export type ShopConfig = {
  apiBind: ShopApiBindConfig;
  /** 价格离群阈值：相对同类缓存中位价的允许下限倍数（默认 0.25） */
  priceOutlierMinRatio: number;
  /** 价格离群阈值：相对同类缓存中位价的允许上限倍数（默认 4.0） */
  priceOutlierMaxRatio: number;
  /** 本地固定类目表（可配置，AI 不可增删） */
  categories: ShopCategoryDef[];
  updatedAt: string;
};

/** 代码向客服注入的事实信息（AI 不可编造） */
export type ShopServiceFacts = {
  storeName: string;
  storeTierLabel: string;
  shipFromCity: string;
  destCity: string;
  distanceLevelLabel: string;
  estimatedDeliveryText: string;
  shippingFeeText: string;
  returnPolicyText: string;
  productContext?: {
    name: string;
    price: number;
    skuSummary: string;
    stockSummary: string;
  };
};
