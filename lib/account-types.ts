// lib/account-types.ts
// 真实账户系统核心类型定义（冷热分离、8KB 热数据红线、预留商城/工作标准接口）

export type AccountOwnerKind = "user" | "character";

/** 旧版单用户全局账户 ID；阶段 B/C 完成迁移前保留兼容，新多用户账户格式为 `user:<userIdentityId>`。 */
export const USER_ACCOUNT_ID = "user";

export function getUserAccountId(userId?: string | null): string {
  const clean = typeof userId === "string" ? userId.trim() : "";
  if (!clean || clean === USER_ACCOUNT_ID) return USER_ACCOUNT_ID;
  return clean.startsWith("user:") ? clean : `user:${clean}`;
}

export function getCharAccountId(characterId: string): string {
  return characterId.startsWith("char:") ? characterId : `char:${characterId}`;
}

export function parseAccountId(accountId: string): { kind: AccountOwnerKind; userId?: string; characterId?: string; isLegacyUser?: boolean } {
  if (accountId.startsWith("char:")) {
    return { kind: "character", characterId: accountId.slice(5) };
  }
  if (accountId.startsWith("user:")) {
    const userId = accountId.slice(5).trim();
    return { kind: "user", userId: userId || undefined };
  }
  return { kind: "user", isLegacyUser: true };
}

export type WealthTierTag = "tight" | "modest" | "comfortable" | "affluent" | "wealthy";

export type SpendingPersonality = "frugal" | "rational" | "indulgent" | "impulsive";

/** 消费画像（联动钱包、金融与商城大促囤货行为，由 AI 读人设+记忆生成或用户微调） */
export type AccountSpendingProfile = {
  personality: SpendingPersonality;
  /** 大促囤货倾向 */
  stockupTendency: "low" | "medium" | "high";
  /** 偏好消费类目（最多 3 个类目名/关键词） */
  preferredCategories: string[];
  /** 一句话消费观 */
  summary: string;
  generatedBy: "ai" | "default" | "manual";
  updatedAt: string;
};

export type HousingKind = "own" | "rent" | "family" | "dorm" | "none";

export type MealMode = "self_buy" | "home_cook" | "canteen" | "dine_out";

export type MealSlot = "breakfast" | "lunch" | "dinner";

export type MealTier = "low" | "mid" | "high";

export type NonCashAssetKind =
  | "property"
  | "equity"
  | "vehicle"
  | "collection"
  | "term_deposit"
  | "stock"
  | "receivable"
  | "other";

export type NonCashRefType = "term_deposit" | "company_equity" | "stock_holding" | "iou_receivable";

export type NonCashAsset = {
  id: string;
  name: string;
  kind: NonCashAssetKind;
  /** 估值（非负整数，单位元；当存在 refType+refId 时，估值由金融系统动态计算，此字段仅作回退快照） */
  value: number;
  /** 阶段 0 引用而非复制：定期存款、公司股权、股票持仓均通过引用由金融系统实时计算估值 */
  refType?: NonCashRefType;
  refId?: string;
  /** 抵押标记：被某笔抵押贷款合约锁定时记录合约 ID，抵押期间不可减持、不可二次抵押 */
  pledgedByContractId?: string;
};

export type RecurringPeriod = "daily" | "weekly" | "monthly" | "yearly";

export type EssentialBillKind =
  | "rent"
  | "water"
  | "electricity"
  | "utility"
  | "property"
  | "tuition"
  | "loan"
  | "other";

export type RecurringItem = {
  id: string;
  name: string;
  direction: "in" | "out";
  minAmount: number;
  maxAmount: number;
  period: RecurringPeriod;
  minCount: number;
  maxCount: number;
  category: string;
  /** "self" 表示本人付款，否则为副卡 ID 或 NPC 标识 */
  payer: string;
  /** 是否为必要账单（欠缴会推导逾期/停水停电状态） */
  isEssentialBill?: boolean;
  billKind?: EssentialBillKind;
};

/** 存在热数据中的极简周期调度状态 */
export type RecurringItemState = {
  id: string;
  /** YYYY-MM-DD */
  nextDueDate: string;
  /** 累计未缴金额（正整数，0 表示已结清） */
  overdueAmount: number;
  /** 逾期天数 */
  overdueDays: number;
  /** 提醒状态：upcoming=即将到期，overdue=已逾期 */
  alert?: "upcoming" | "overdue";
};

export type MealSlotRecord = {
  status: "paid" | "missed" | "fed";
  tier?: MealTier;
  amount?: number;
  at?: string;
};

export type DailyMealState = {
  /** YYYY-MM-DD */
  date: string;
  breakfast?: MealSlotRecord;
  lunch?: MealSlotRecord;
  dinner?: MealSlotRecord;
  /** 连续漏餐计数，上限 9，吃上一顿立即清零 */
  missedStreak: number;
  /** 今日已经提醒过 user 的饭点（用于区分“提醒过未吃”还是“整个饭点没上线”） */
  remindedSlots: MealSlot[];
};

export type LedgerSource =
  | "recurring"
  | "meal"
  | "lifestyle"
  | "unexpected"
  | "holiday"
  | "transfer"
  | "red_packet"
  | "gift"
  | "subcard"
  | "ai_proposal"
  | "pay"
  | "earn"
  | "bank"
  | "iou"
  | "stock"
  | "dividend"
  | "manual"
  | "merged";

/** 紧凑流水结构：单条 JSON 约 80~110 字节，60 条稳控在 8KB 红线内 */
export type AccountLedgerEntry = {
  id: string;
  /** ISO 时间戳 */
  t: string;
  /** 方向：in=收入, out=支出 */
  d: "in" | "out";
  /** 正整数金额（元） */
  a: number;
  /** 分类 */
  c: string;
  /** 标题/备注 */
  n: string;
  src?: LedgerSource;
  /** 副卡标注（如 "副卡·保姆"）或银行卡简称 */
  card?: string;
  /** 关联银行卡 ID（走银行卡直接消费/转账时记录） */
  bankCardId?: string;
  /** 变动后该银行卡活期余额（可选，用于银行卡流水展示） */
  bal?: number;
  /** 副卡流水方向：issued=他人刷我签发的副卡（扣我账）；held=我刷他人/NPC签发的副卡（未扣本人零钱） */
  subCardDirection?: "issued" | "held";
  /** 关联交易 ID */
  txId?: string;
  /** 礼物商品名 */
  gift?: string;
  /** 阶段 A 多用户隔离：交易对手实体 ID（user:<id> / char:<id> / npc:<id>），保持热数据紧凑 */
  cp?: string;
  /** 阶段 A 多用户隔离：参与方实体 ID 列表 */
  participantIds?: string[];
};

export type SubCardHolderType = "user" | "character" | "npc";

export type SubCardStatus = "active" | "frozen" | "revoked" | "expired";

export type SubCard = {
  id: string;
  /** 脱敏卡号，如 "6222 **** 8801" */
  cardNumber: string;
  holderType: SubCardHolderType;
  /** 持卡人 ID：新数据对用户记真实 user:<id>（兼容裸 userId 与旧数据 "user"），角色为 characterId，NPC 为 slug */
  holderId: string;
  holderName: string;
  /** 阶段 A 多用户隔离：参与方实体 ID 列表（主卡人 + 持卡人） */
  participantIds?: string[];
  /** 月额度（正整数） */
  monthlyLimit: number;
  /** 单笔上限（正整数） */
  singleLimit: number;
  /** 本月已用（非负整数） */
  monthlyUsed: number;
  /** 每月重置日（1~28） */
  resetDay: number;
  /** 上次重置月份 YYYY-MM */
  lastResetMonth: string;
  status: SubCardStatus;
  /** 可选：副卡到期时间（ISO 时间戳或 YYYY-MM-DD；到期后自动视为 expired 并退出双方活跃列表） */
  expiresAt?: string;
  /** 可选：副卡撤销/停用时间（ISO 时间戳） */
  revokedAt?: string;
  /** 可选：持卡人与主卡人的关系/用途标签（如 "保姆采买"、"助理公务"、"配偶"） */
  roleLabel?: string;
  /** 可选：关联的主卡银行卡 ID（若不填默认优先扣现金并可按规则从日常卡自动补扣） */
  linkedBankCardId?: string;
  /** 可选（仅 NPC 副卡）：上次自动周期消费日期 YYYY-MM-DD（幂等防重） */
  lastAutoSpendDate?: string;
  /** 可选（仅 NPC 副卡）：是否启用自动日常消费（未显式设为 false 时默认启用） */
  autoSpendEnabled?: boolean;
  createdAt: string;
};

export type SubCardProposal = {
  id: string;
  ownerAccountId: string;
  ownerName: string;
  holderType: SubCardHolderType;
  holderId: string;
  holderName: string;
  /** 阶段 A 多用户隔离：参与方实体 ID 列表 */
  participantIds?: string[];
  monthlyLimit: number;
  singleLimit: number;
  note: string;
  status: "pending" | "accepted" | "declined";
  createdAt: string;
};

export type UnifiedTxType = "transfer" | "red_packet" | "gift";
export type UnifiedTxStatus = "pending" | "completed" | "declined" | "expired_refund";

/** 转账、红包、礼物统一交易记录 */
export type UnifiedTransaction = {
  id: string;
  fromAccountId: string;
  toAccountId: string;
  /** 阶段 A 多用户隔离：发起方规范实体 ID（如 user:<id> / char:<id>） */
  fromEntityId?: string;
  /** 阶段 A 多用户隔离：接收方规范实体 ID（如 user:<id> / char:<id>） */
  toEntityId?: string;
  /** 阶段 A 多用户隔离：参与方规范实体 ID 列表 */
  participantIds?: string[];
  fromName: string;
  toName: string;
  amount: number;
  type: UnifiedTxType;
  note: string;
  giftName?: string;
  status: UnifiedTxStatus;
  createdAt: string;
  /** 红包 24h 过期时间 ISO */
  expiresAt?: string;
  resolvedAt?: string;
  /** 关联聊天消息 ID（可选） */
  messageId?: string;
  /** 群聊拼手气红包池标记（true 表示多人分领在途池，总金额冻结在发送方 pendingTxs 中） */
  isGroupPool?: boolean;
  /** 群红包总份数（正整数） */
  totalCount?: number;
  /** 群红包已领份数 */
  claimedCount?: number;
  /** 群红包当前剩余在途金额（整数元；初始等于 amount，每次领取扣减，超时退回此余额） */
  remainingAmount?: number;
  /** 群红包已领取记录（严格幂等防重领，key 为领取方规范存储账户 ID，value 为该人领到的整数金额） */
  claimedMap?: Record<string, number>;
  /** 资金扣款来源：wallet=钱包零钱（默认兼容旧数据）；bank_card=银行卡活期 */
  fundingSource?: "wallet" | "bank_card";
  /** 扣款银行卡 ID（fundingSource=bank_card 时记录，供拒收/24h超时原路退卡） */
  fromCardId?: string;
  /** 扣款银行卡展示名（卡名/别名+尾号，绝不含完整卡号或密码） */
  fromCardLabel?: string;
  /** 收款落点渠道：bank_card=优先入账对方日常卡（无卡回退零钱）；wallet=入账钱包零钱 */
  settlementChannel?: "wallet" | "bank_card";
  /** 实际入账银行卡 ID（入日常卡时回填） */
  toCardId?: string;
};

/** AI 向 user 发起的待确认付费/收款请求（绝不自动扣 user 现金） */
export type UserPaymentRequest = {
  id: string;
  requesterAccountId: string;
  requesterName: string;
  /** 阶段 A 多用户隔离：目标付款用户实体 ID（user:<id>） */
  targetUserId?: string;
  /** 阶段 A 多用户隔离：参与方规范实体 ID 列表 */
  participantIds?: string[];
  amount: number;
  kind: "collect" | "pay_for_me" | "gift_confirm";
  title: string;
  note: string;
  status: "pending" | "paid" | "declined";
  createdAt: string;
  resolvedAt?: string;
};

export type MonthlySummary = {
  /** YYYY-MM */
  month: string;
  totalIn: number;
  totalOut: number;
  topCategories: Array<{ c: string; a: number }>;
  maxTx?: { n: string; a: number; d: "in" | "out" };
  diningTotal: number;
  cashDelta: number;
  nonCashDelta: number;
  /** 仅 user 点开月度小结时按需生成并缓存 */
  aiComment?: string;
};

export type AccessLogEntry = {
  t: string;
  ok: boolean;
  by: string;
};

export type AccountSettings = {
  /** user 三餐懒人模式：开启后饭点自动扣，默认 false（手动点选） */
  lazyMealMode: boolean;
  /** 是否自动缴纳到期必要账单，默认 true */
  autoPayBills: boolean;
  /** AI 单笔提议上限占当前现金比例，默认 0.2（20%） */
  aiMaxSingleRatio: number;
  /** AI 每日提议总额上限占当前现金比例，默认 0.4（40%） */
  aiDailyCapRatio: number;
};

/** 热数据：存储在 acct:<id>，严格控制在 8KB 以内 */
export type AccountHotState = {
  id: string;
  ownerKind: AccountOwnerKind;
  ownerName: string;
  /** 现金余额（整数元，可消费） */
  cash: number;
  /** 非现金资产分项（最多 8 项，与冷数据同步快照以便快速计算总资产） */
  nonCash: NonCashAsset[];
  /** 阶层简标 & 吃饭方式冗余（热路径无需读冷数据） */
  tierTag: WealthTierTag;
  tierLabel: string;
  mealMode: MealMode;
  mealPrices: { low: number; mid: number; high: number };
  /** 估算月均支出（用于按比例缩放阶层流水与意外开支） */
  estMonthlySpend: number;
  /** 周期条目的惰性调度状态 */
  itemStates: RecurringItemState[];
  /** 今日三餐状态 */
  todayMeals: DailyMealState;
  /** 最近流水（最多 60 条，新在前） */
  ledger: AccountLedgerEntry[];
  /** 月度汇总（最多 6 个月，新在前） */
  monthlySummaries: MonthlySummary[];
  /** 副卡列表（挂在主账户上） */
  subCards: SubCard[];
  /** 待确认的副卡开通提议 */
  subCardProposals: SubCardProposal[];
  /** 与本账户相关的在途交易（待领红包/待领转账/待收礼物，已完结的自动清理出热态或保留最近几条） */
  pendingTxs: UnifiedTransaction[];
  /** 待 user 确认的收款/代付请求 */
  paymentRequests: UserPaymentRequest[];
  /** 查看记录（最多 10 条，新在前） */
  accessLogs: AccessLogEntry[];
  /** 密码校验与锁定状态 */
  failedAttempts: number;
  lockUntil?: string;
  unlockedUntil?: string;
  /** 是否已设置密码（热态只存布尔值，绝不存明文密码） */
  hasPassword: boolean;
  /** AI 每日提议额度使用记录 */
  aiDailyProposal: { date: string; total: number };
  /** 本月已记录的意外开支月份 YYYY-MM（防同月重复触发） */
  lastUnexpectedMonth?: string;
  /** 上次结算日期 YYYY-MM-DD */
  lastSettledDate: string;
  /** 上次月度汇总生成的月份 YYYY-MM */
  lastSummaryMonth?: string;
  /** 上次月度汇总时的现金/非现金基线（用于算变化） */
  monthStartCash: number;
  monthStartNonCash: number;
  settings: AccountSettings;
  /** 最近一次结算中产生的待办提醒 */
  alerts: string[];
  updatedAt: string;
};

/** 冷数据：存储在 prof:<id>，仅在创建、编辑画像、验证密码或读取周期定义时访问 */
export type AccountProfileCold = {
  id: string;
  ownerKind: AccountOwnerKind;
  ownerName: string;
  /** 阶层一句话描述 */
  tierDescription: string;
  tierTag: WealthTierTag;
  /** 初始现金（非负整数） */
  initialCash: number;
  /** 非现金分项（最多 8 项） */
  nonCash: NonCashAsset[];
  housing: HousingKind;
  mealMode: MealMode;
  mealPrices: { low: number; mid: number; high: number };
  /** 周期性条目完整定义（非工作收入 + 固定开销 + 家政采买/食堂等） */
  recurringItems: RecurringItem[];
  /** 可选生日 MM-DD，用于触发节日/生日礼金 */
  birthday?: string;
  /** 账户密码（仅存冷数据本地比对，绝不进入任何提示词） */
  password?: string;
  /** 密码线索（可进入 char 提示词让角色暗示） */
  passwordHint?: string;
  /** 仅用户钱包生效：用户本人进入是否免输密码（角色反查岗仍需校验该密码） */
  userSelfPasswordFree?: boolean;
  /** 阶段 D：消费画像（消费性格、大促囤货倾向与偏好类目，由 AI 读人设+记忆生成） */
  spendingProfile?: AccountSpendingProfile;
  generatedBy: "ai" | "default" | "manual";
  createdAt: string;
  updatedAt: string;
};

/** 给日历/生活系统读取的只读财务状态摘要 */
export type AccountLifeEffectSummary = {
  accountId: string;
  missedMealsStreak: number;
  hasOverdueBills: boolean;
  overdueBillNames: string[];
  hasWaterOrPowerCut: boolean;
  isCashTight: boolean;
  summaryNote: string;
};

/** 预留标准接口入参：pay / earn / payByCard */
export type AccountPayInput = {
  amount: number;
  title: string;
  category?: string;
  source?: LedgerSource;
  giftName?: string;
  txId?: string;
  /** 消费属于餐饮外卖时，可自动触发 fed() 标记已吃不重复扣三餐 */
  mealSlot?: MealSlot;
  /** 指定支付方式：auto=零钱→非私房银行卡→可用副卡智能兜底；wallet=仅钱包零钱；bank_card=银行卡；subcard=副卡 */
  paymentMethod?: "auto" | "wallet" | "bank_card" | "subcard";
  /** 指定扣款银行卡 ID（paymentMethod=bank_card 时生效，严禁自动动用私房卡） */
  bankCardId?: string;
  /** 指定副卡主账户 ID（paymentMethod=subcard 时可选） */
  subCardOwnerAccountId?: string;
  /** 指定副卡 ID（paymentMethod=subcard 时可选） */
  subCardId?: string;
  /** 当前会话/操作所属用户账户 ID（多用户隔离校验，防止跨用户读取或扣错其他用户的副卡） */
  activeUserAccountId?: string;
};

export type AccountEarnInput = {
  amount: number;
  title: string;
  category?: string;
  source?: LedgerSource;
  txId?: string;
};

export type AccountMutationResult = {
  ok: boolean;
  error?: string;
  code?: "INVALID_AMOUNT" | "INSUFFICIENT_CASH" | "CARD_FROZEN" | "CARD_REVOKED" | "CARD_EXPIRED" | "CARD_SINGLE_LIMIT" | "CARD_MONTHLY_LIMIT" | "CARD_NOT_FOUND" | "PROPOSAL_REJECTED" | "LOCKED";
  entry?: AccountLedgerEntry;
  cashAfter?: number;
};

export type AccountNoticeDetail = {
  accountId: string;
  title: string;
  message: string;
  kind?: "info" | "warning" | "income" | "expense" | "card_declined";
};

export type SubCardActivityBannerDetail = {
  ownerAccountId: string;
  title: string;
  body: string;
  totalAmount: number;
  count: number;
};
