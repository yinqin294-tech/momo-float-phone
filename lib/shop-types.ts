// lib/shop-types.ts
// 购物系统核心类型定义（阶段 A：商品/店铺/评价/客服/购物车；阶段 B：地址簿/下单/付款/状态机/惰性物流/异常/售后/地图联动）

export type ShopStoreTier = "budget" | "mid" | "premium" | "luxury";

export type ShopDomainEventKind = "order" | "parcel" | "sale";

export type ShopDistanceLevel = 0 | 1 | 2 | 3 | 4;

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
  distanceLevel: ShopDistanceLevel;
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
  isUserReview?: boolean;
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
  resolutionNote?: string;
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

/** 分享到聊天的商品快照（自包含：即使 shop:cache 被 LRU 淘汰，点击卡片也能零 AI 成本无损重建详情） */
export type ShopProductShareSnapshot = {
  productId: string;
  storeId: string;
  storeName: string;
  categoryId: string;
  name: string;
  basePrice: number;
  /** 分享时展示的单价（优先为已选 SKU 价格，否则为 basePrice） */
  price: number;
  selectedSkuId?: string;
  selectedSkuName?: string;
  skus: ShopSku[];
  summary: string;
  tags: string[];
  shipFromCityId: string;
  shipFromCityName: string;
  rating: number;
  icon: string;
  toneIdx: number;
  promoDiscount?: number;
  storeTier?: ShopStoreTier;
  /** 分享时的时间戳 */
  sharedAt?: string;
};

/** 全局商品缓存（shop:cache，严格 ≤ 30KB，LRU 淘汰最久未用） */
export type ShopCacheStore = {
  slots: Record<string, ShopQueryCacheSlot>;
  stores: Record<string, ShopStore>;
  products: Record<string, ShopProduct>;
  reviews: Record<string, ShopReviewCacheEntry>;
  /** 客服聊天记录（每店只留最近 10 条，也受总大小守卫约束） */
  serviceThreads: Record<string, ShopServiceThread>;
  /** 被分享到聊天的商品 ID（LRU 淘汰时优先保护，上限 40 条） */
  pinnedProductIds?: string[];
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

// ── 阶段 B：地址簿、订单状态机、惰性物流、异常、售后、月度汇总、提示词事件 ──

export type ShopRecipientKind = "user" | "character" | "npc";

export type ShopAddress = {
  id: string;
  recipientKind: ShopRecipientKind;
  /** 若为角色，记录 characterId */
  recipientId?: string;
  recipientName: string;
  cityId: string;
  cityName: string;
  /** 地点名（可来自面对面地图） */
  placeName: string;
  /** 面对面地图关联（可选，用于精确坐标测距与在家判定） */
  atlasId?: string;
  placeId?: string;
  x?: number;
  y?: number;
  note?: string;
  isDefault?: boolean;
};

export type ShopOrderStatus =
  | "pending_ship"      // 待发货
  | "shipped"           // 已发货
  | "in_transit"        // 运输中
  | "out_for_delivery"  // 派送中
  | "awaiting_pickup"   // 待收货（含代收）
  | "signed"            // 已签收
  | "to_review"         // 待评价
  | "completed"         // 已完成
  | "canceled"          // 发货前取消
  | "refunding"         // 退款中
  | "returning"         // 退货中
  | "refunded"          // 已退款
  | "lost"              // 丢件
  | "rejected";         // 拒收

export type ShopLogisticsStage =
  | "created"
  | "picked"
  | "hub_arrive"
  | "hub_depart"
  | "dest_arrive"
  | "delivering"
  | "awaiting_pickup"
  | "signed"
  | "anomaly"
  | "return_transit"
  | "refunded";

export type ShopLogisticsNode = {
  id: string;
  stage: ShopLogisticsStage;
  at: string; // ISO 时间戳（订单创建时按种子随机规划，惰性显示 ≤ now 的节点）
  city: string;
  title: string;
  detail: string;
  isAnomaly?: boolean;
};

export type ShopAnomalyKind = "delay" | "lost" | "damaged" | "rejected";

export type ShopLogisticsAnomaly = {
  id: string;
  kind: ShopAnomalyKind;
  triggeredAt: string;
  source: "auto" | "manual" | "ai";
  reason: string;
  /** 延误小时数（仅 delay 有值） */
  delayHours?: number;
  weatherTag?: string;
  resolved?: boolean;
};

export type ShopAfterSaleKind = "refund_only" | "return_refund" | "reship";
export type ShopAfterSaleReason =
  | "quality"
  | "damaged"
  | "lost"
  | "wrong_item"
  | "no_reason"
  | "cancel_before_ship";

export type ShopAfterSaleRecord = {
  id: string;
  kind: ShopAfterSaleKind;
  reason: ShopAfterSaleReason;
  reasonDetail: string;
  requestedAmount: number;
  /** 无理由退货扣除运费自理后的实际可退金额 */
  approvedAmount: number;
  status: "pending" | "approved" | "returning" | "completed" | "rejected";
  aiMerchantReply: string;
  ruleCheckNote: string;
  returnNode?: { at: string; text: string };
  createdAt: string;
  resolvedAt?: string;
};

export type ShopOrderItem = {
  productId: string;
  skuId: string;
  storeId: string;
  storeName: string;
  categoryId: string;
  productName: string;
  skuName: string;
  icon: string;
  toneIdx: number;
  unitPrice: number;
  quantity: number;
  shipFromCityId: string;
  shipFromCityName: string;
};

export type ShopPaymentMethod = {
  kind: "self" | "subcard";
  /** 扣款账户 ID（本人为 payerAccountId；副卡为主账户 ownerAccountId） */
  payerAccountId: string;
  /** 副卡信息（退款必须退回 ownerAccountId 主账户） */
  subCardId?: string;
  subCardOwnerAccountId?: string;
  subCardLabel?: string;
  ledgerEntryId?: string;
};

export type ShopOrder = {
  id: string;
  /** 订单归属下单账户（user:<id> / char:<id>，兼容旧数据 "user"） */
  buyerAccountId: string;
  /** 阶段 A 多用户隔离：下单所属主用户实体 ID（若买家为用户或其小号，则填 user:<id>） */
  ownerUserId?: string;
  /** 若寄给某个角色，记录 characterId（用于 char 签收、查手机联动与提示词） */
  recipientCharacterId?: string;
  /** 阶段 A 多用户隔离：收件人规范实体 ID（user:<id> / char:<id> / npc:<id>） */
  recipientEntityId?: string;
  /** 阶段 A 多用户隔离：参与方规范实体 ID 列表（买家 + 付款主卡人 + 收件人） */
  participantIds?: string[];
  storeId: string;
  storeName: string;
  items: ShopOrderItem[];
  /** 金额明细（全正整数/非负整数） */
  goodsAmount: number;
  shippingFee: number;
  discountAmount: number;
  paidAmount: number;
  address: ShopAddress;
  payment: ShopPaymentMethod;
  shipFromCityId: string;
  shipFromCityName: string;
  distanceLevel: ShopDistanceLevel;
  /** 天气快照（延误概率计算依据） */
  weatherTag?: string;
  /** 完整状态机当前态 */
  status: ShopOrderStatus;
  /** 创建时一次性规划的惰性物流节点 */
  timeline: ShopLogisticsNode[];
  /** 预计送达时间 ISO */
  estimatedDeliveryAt: string;
  /** 代收人说明（如 "驿站代收" / "保姆代收" / "门卫代收"） */
  pickupHolder?: string;
  /** 签收时间 ISO */
  signedAt?: string;
  /** 异常记录 */
  anomaly?: ShopLogisticsAnomaly;
  /** 售后单 */
  afterSale?: ShopAfterSaleRecord;
  /** 是否已评价 */
  reviewed?: boolean;
  /** 阶段 C：礼物字段（char 送用户时 giftMystery=true，用户确认收货前保密不剧透） */
  isGift?: boolean;
  giftNote?: string;
  giftFromName?: string;
  giftMystery?: boolean;
  giftRevealedAt?: string;
  /** 阶段 C：富人管家/保姆代买标注 */
  purchasedByProxyName?: string;
  /** 阶段 C：消费来源（normal=常规下单, habit=阶层习惯, schedule=日程联动, chat_proposal=聊天AI提议, pay_for_me=代付） */
  orderSource?: "normal" | "habit" | "schedule" | "chat_proposal" | "pay_for_me";
  /** 阶段 C：日程联动网购稳定硬去重键（sched:<characterId>:<date>:<itemId>） */
  sourceScheduleEventId?: string;
  /** 阶段 C：关联的日程条目 ID（防重复提取，兼容历史数据） */
  linkedScheduleItemId?: string;
  /** 丢件补发关联的上一单 ID */
  reshippedFromOrderId?: string;
  /** 已经同步过查手机短信的阶段键，防止重复发短信 */
  notifiedStages?: string[];
  createdAt: string;
  updatedAt: string;
};

/** 阶段 C：浏览足迹（角色浏览记录封顶 30 条，紧凑结构） */
export type ShopBrowsingItem = {
  productId: string;
  storeId: string;
  storeName: string;
  categoryId: string;
  productName: string;
  price: number;
  icon: string;
  toneIdx: number;
  viewedAt: string;
};

/** 阶段 C：char 发起的“帮我付一下”待确认代付请求（绝不自动扣用户资金） */
export type ShopPayForMeRequest = {
  id: string;
  requesterCharacterId: string;
  requesterName: string;
  /** 阶段 A 多用户隔离：被请求代付的主用户实体 ID（user:<id>） */
  targetUserId?: string;
  /** 阶段 A 多用户隔离：参与方规范实体 ID 列表 */
  participantIds?: string[];
  productName: string;
  skuName: string;
  unitPrice: number;
  quantity: number;
  totalAmount: number;
  note?: string;
  status: "pending" | "paid" | "declined";
  orderId?: string;
  createdAt: string;
  resolvedAt?: string;
};

/** 超过 50 单后归并的月度购物汇总 */
export type ShopMonthlySummary = {
  month: string; // YYYY-MM
  orderCount: number;
  totalSpent: number;
  byCategory: Record<string, number>;
};

/** 我的评价（签收后提交） */
export type ShopUserReview = {
  id: string;
  orderId: string;
  productId: string;
  productName: string;
  skuName: string;
  rating: 1 | 2 | 3 | 4 | 5;
  content: string;
  createdAt: string;
};

/** 购物系统近期提示词事件（严格紧凑，用于一行状态与事件段） */
// ── 阶段 D：大促日历、优惠券、限时秒杀与经济提示词总预算 ──

export type ShopSaleKind =
  | "new_year"      // 年货节（锚定春节前）
  | "valentine"     // 情人节 2.14
  | "520"           // 520 礼遇季
  | "618"           // 618 年中大促
  | "qixi"          // 七夕
  | "back_to_school"// 开学季（锚定 8 月下旬~9 月初）
  | "double_11"     // 双11 狂欢节
  | "double_12";    // 双12 年终返场

export type ShopSaleEvent = {
  id: string;
  kind: ShopSaleKind;
  name: string;
  tagline: string;
  startDate: string; // YYYY-MM-DD
  endDate: string;   // YYYY-MM-DD
  /** 大促物流发货延迟额外小时数 */
  shipDelayBonusHours: number;
  /** 大促延误概率加成（0~0.5） */
  delayRateBonus: number;
  /** 按店铺档次给定的折扣系数区间（基准价不变，展示价=基准价×折扣，奢侈档少打折） */
  tierDiscountRanges: Record<ShopStoreTier, [number, number]>;
};

export type ShopCouponType = "full_reduce" | "percent_off" | "free_shipping";
export type ShopCouponScope = "all" | "category" | "store";

export type ShopCoupon = {
  id: string;
  title: string;
  type: ShopCouponType;
  /** 最低消费门槛（元，0 表示无门槛） */
  threshold: number;
  /** 面额：满减为减免元数；折扣为折扣百分比（如 85 表示 8.5 折，最高减 maxDiscount）；运费券为 0 */
  value: number;
  maxDiscount?: number;
  scope: ShopCouponScope;
  /** scope=category 时为 categoryId；scope=store 时为 storeId */
  scopeTargetId?: string;
  scopeLabel: string;
  /** YYYY-MM-DD 过期日（含当天有效，次日自动清理） */
  expiresDate: string;
  status: "available" | "used" | "expired";
  saleId?: string;
  issuedAt: string;
};

export type ShopFlashSaleItem = {
  id: string;
  slotKey: string; // `${date}:${hourSlot}`
  productId: string;
  storeId: string;
  storeName: string;
  categoryId: string;
  productName: string;
  skuId: string;
  skuName: string;
  icon: string;
  toneIdx: number;
  shipFromCityId: string;
  shipFromCityName: string;
  originalPrice: number;
  flashPrice: number;
  totalStock: number;
  remainingStock: number;
};

export type ShopPromoSettings = {
  /** auto=自动按中国日历匹配大促，或指定大促种类用于随时体验/测试，off=关闭大促 */
  saleOverride: "auto" | "off" | ShopSaleKind;
};

export type ShopRecentEvent = {
  id: string;
  kind:
    | "parcel_arrived"
    | "parcel_pickup"
    | "parcel_delay"
    | "parcel_lost"
    | "parcel_damaged"
    | "order_refund"
    | "gift_received"
    | "gift_secret_in_transit"
    | "gift_revealed"
    | "char_shop_buy"
    | "sale_start"
    | "sale_stockup";
  orderId: string;
  /** 严格隐私：只写商品名和金额量感/状态，绝不写具体门牌地址；神秘礼物签收前绝不写商品名 */
  fact: string;
  createdAt: string;
};

/** 账户级购物数据（shop:<账户id>，严格 ≤ 10KB） */
export type ShopAccountData = {
  accountId: string;
  cart: ShopCartItem[];
  favoriteProductIds: string[];
  /** 最近 50 单热存 */
  orders: ShopOrder[];
  /** 超过 50 单自动归并的月度汇总 */
  monthlySummaries: ShopMonthlySummary[];
  /** 收货地址簿（上限 10 条） */
  addresses: ShopAddress[];
  /** 我的评价（上限 20 条） */
  myReviews: ShopUserReview[];
  /** 近期包裹与订单事件（供提示词事件段读取，上限 6 条） */
  recentEvents: ShopRecentEvent[];
  /** 阶段 C：浏览足迹（上限 30 条，供查手机实时联动） */
  browsingHistory: ShopBrowsingItem[];
  /** 阶段 C：待确认代付请求（上限 10 条） */
  payForMeRequests: ShopPayForMeRequest[];
  /** 阶段 C：角色最近习惯性消费日期 YYYY-MM-DD（防同日重复生成） */
  lastHabitShopDate?: string;
  /** 阶段 C：已同步过的日程事件去重键列表（防重复提取，保留最近 120 条） */
  syncedScheduleIds?: string[];
  /** 阶段 D：优惠券（上限 30 张，过期自动清理） */
  coupons: ShopCoupon[];
  /** 阶段 D：记录已领取过哪些大促礼包/已囤货的大促 ID（防重复发券/囤货） */
  claimedSaleIds?: string[];
  /** 阶段 D：记录当前已知的大促状态（用于派发 sale 开始/结束事件） */
  lastNotifiedSaleId?: string;
  /** 店铺 VIP / 会员记录（上限 12 家，联动邮箱 VIP 活动推送与查手机商家活动短信） */
  storeVips?: ShopStoreVipRecord[];
  updatedAt: string;
};

export type ShopStoreVipTier = "silver" | "gold" | "black";

export type ShopStoreVipRecord = {
  storeId: string;
  storeName: string;
  storeTier: ShopStoreTier;
  categoryId: string;
  vipTier: ShopStoreVipTier;
  totalOrders: number;
  totalSpent: number;
  joinedAt: string;
  /** 上次推送 VIP 活动邮件/短信的日期 YYYY-MM-DD（防高频骚扰） */
  lastPushDate?: string;
  source: "auto_spend" | "manual" | "persona_seed";
};

/** 5 档距离时效与运费配置 */
export type ShopDistanceTierConfig = {
  label: string;
  minHours: number;
  maxHours: number;
  shippingFee: number;
  freeThreshold: number;
};

/** 阶段 B 物流与异常概率可配置规则 */
export type ShopLogisticsSettings = {
  distanceTiers: Record<ShopDistanceLevel, ShopDistanceTierConfig>;
  /** 自动确认收货天数（1~30，默认 7） */
  autoConfirmDays: number;
  /** 4 类异常基础概率（0 ~ 1） */
  anomalyRates: {
    delay: number;
    lost: number;
    damaged: number;
    rejected: number;
  };
  /** 极端天气下延误概率（0 ~ 1，默认 0.35） */
  extremeWeatherDelayRate: number;
  /** 是否启用天气影响物流延误 */
  enableWeatherEffect: boolean;
  /** 测试用天气覆写：auto=按城市日期确定性模拟，其他值强制指定 */
  weatherOverride: "auto" | "sunny" | "rain" | "storm" | "blizzard" | "typhoon";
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
  /** 阶段 B：物流时效、运费与异常触发概率配置 */
  logistics: ShopLogisticsSettings;
  /** 阶段 D：大促配置 */
  promo: ShopPromoSettings;
  /** 阶段 D：整个经济系统（账户+金融+购物）注入提示词的总字数预算（可配置 240~900，默认 460） */
  economyPromptBudget: number;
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
