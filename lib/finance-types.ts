// lib/finance-types.ts
// 金融系统完整类型定义（阶段 0 引用估值 + 阶段 A 银行与借条 + 阶段 B 公司注册表 + 阶段 C 股票市场 + 独立 API 绑定）

export type FinanceEventKind =
  | "contract"
  | "overdue"
  | "price"
  | "listed"
  | "subcard_audit"
  | "stash_discovered"
  | "card_transfer";

export type BankCardSeriesConfig = {
  standard: string;
  platinum: string;
  black: string;
  corporate: string;
};

export type BankCardPurpose = "daily" | "savings" | "stash" | "corporate" | "investment";

export type BankCardVisibility = "normal" | "private";

export type CreditImpression = "good" | "normal" | "bad";

export type InvestmentStyle = "none" | "conservative" | "aggressive" | "insider";

export type TermDepositTier = {
  id: string;
  label: string;
  /** 存期天数（如 90 / 180 / 365） */
  days: number;
  /** 年化利率（小数，如 0.022 = 2.2%） */
  annualRate: number;
};

/** 全局一份银行画像：存在 fin:bankprof（冷数据） */
export type BankProfileCold = {
  bankName: string;
  /** 活期年化利率（如 0.003 = 0.3%） */
  demandAnnualRate: number;
  /** 定期档位（2~4 档） */
  termTiers: TermDepositTier[];
  /** 信用贷年化利率范围 [min, max] */
  creditLoanRateRange: [number, number];
  /** 抵押贷年化利率范围 [min, max] */
  mortgageLoanRateRange: [number, number];
  /** 逾期日罚息率（如 0.0005 = 0.05%/日） */
  dailyPenaltyRate: number;
  /** 累计罚息封顶占本金比例（如 0.3 = 最多 30% 本金） */
  penaltyCapRatio: number;
  /** 贷款额度相对于（年稳定净收入 + 总资产折算）的倍率范围 [min, max] */
  loanQuotaMultiplierRange: [number, number];
  /** 万事通客户经理姓名 */
  managerName: string;
  /** 客户经理说话语气描述 */
  managerTone: string;
  /** 银行卡片产品系列（用于代码组装规范正式卡名，避免 AI 写长句） */
  cardSeries?: BankCardSeriesConfig;
  generatedBy: "ai" | "default" | "manual";
  updatedAt: string;
};

export type BankCardTier = "standard" | "platinum" | "black";

/** 单张银行卡紧凑流水（每卡最多保留 15 条，守住 fin:<id> 6KB 红线） */
export type BankCardLedgerEntry = {
  id: string;
  /** ISO 时间戳 */
  t: string;
  /** 方向：in=入账，out=支出 */
  d: "in" | "out";
  /** 正整数金额（元） */
  a: number;
  /** 用途/商户备注 */
  n: string;
  /** 分类 */
  c: string;
  /** 变动后该卡活期余额（元） */
  bal: number;
  /** 可选副卡标记（如 "副卡·张三"） */
  card?: string;
};

/** 银行卡（活期余额直接归属每张卡，银行活期总额恒为各卡之和；支持普通卡与私房卡可见级别） */
export type BankCardItem = {
  id: string;
  bankName: string;
  /** 脱敏或展示卡号，如 "6228 **** 9012" */
  cardNumber: string;
  /** 正式卡名：由银行产品系列 + 用途组成，如 "星海私行黑金·日常卡" */
  cardLabel: string;
  /** 简短个性化别名（可选，≤10 字，如 "家用卡"、"私房钱"） */
  alias?: string;
  /** 卡片用途：daily=日常主结算卡 / savings=储蓄卡 / stash=私房卡 / corporate=公务对公卡 / investment=投资关联卡 */
  purpose?: BankCardPurpose;
  /** 可见级别：normal=账户查看密码即可看到；private=私房卡，需额外密码/线索解锁 */
  visibility?: BankCardVisibility;
  /** 角色私房卡是否已被发现/解锁（仅对 private 卡片生效） */
  discovered?: boolean;
  /** 是否为剧情/用户手动新开的空卡（允许余额为 0，不受富人空卡审计拦截） */
  isStoryNewCard?: boolean;
  /** 卡面等级：standard=标准卡，platinum=白金卡，black=黑卡 */
  cardTier?: BankCardTier;
  /** 该卡上的活期存款余额（整数元） */
  demandBalance: number;
  /** 累计待结息的日利息池（浮点数，满 1 元在月结或支取时入账） */
  unsettledInterest: number;
  /** 6 位数字密码（仅本地比对，绝不进提示词） */
  password: string;
  /** 密码提示线索 */
  passwordHint?: string;
  isPrimary?: boolean;
  createdAt: string;
  /** 该银行卡近期流水（最多保留 15 条，新在前） */
  recentEntries?: BankCardLedgerEntry[];
};

export type ContractKind = "demand" | "term" | "loan" | "iou";

export type RepaymentMode = "lump_sum" | "monthly";

export type ContractStatus = "active" | "overdue" | "settled" | "forgiven";

export type CounterpartyKind = "bank" | "user" | "character" | "npc";

/**
 * 合约通用结构（每个账户上限：活期 1，定期 5，贷款 3，借条 5）
 */
export type FinanceContract = {
  id: string;
  kind: ContractKind;
  /** 对手方类型 */
  counterpartyKind: CounterpartyKind;
  /** 对手方标识：bank 为 "bank"，角色为 "char:<id>"，用户为 "user:<id>"（兼容旧 "user"），NPC 为 "npc:<name>" */
  counterpartyId: string;
  counterpartyName: string;
  /** 阶段 A 多用户隔离：合约归属主用户实体 ID（若本账户或对手方为用户） */
  ownerUserId?: string;
  /** 阶段 A 多用户隔离：参与方规范实体 ID 列表 */
  participantIds?: string[];
  /** 借条/贷款方向：当 kind 为 iou 时，borrow 表示本账户是借款人（负债），lend 表示本账户是出借人（债权）；loan 恒为 borrow */
  direction?: "borrow" | "lend";
  /** 原始本金（正整数） */
  principal: number;
  /** 当前剩余未还本金（正整数，存单则为当前存单本金） */
  remainingPrincipal: number;
  /** 年化利率（小数，借条可为 0） */
  annualRate: number;
  /** 起息/起借日期 YYYY-MM-DD */
  startDate: string;
  /** 到期日期 YYYY-MM-DD（活期无固定到期日，填 "9999-12-31"） */
  endDate: string;
  repaymentMode: RepaymentMode;
  status: ContractStatus;
  /** 已累计产生的正常利息（待付或已结） */
  accruedInterest: number;
  /** 逾期天数 */
  overdueDays: number;
  /** 已累计逾期罚息（受 penaltyCapRatio * principal 封顶限制） */
  penaltyInterest: number;
  /** 定期是否到期自动续存 */
  autoRollover?: boolean;
  /** 定期档位 ID */
  termTierId?: string;
  /** 抵押贷绑定的账户非现金资产 ID（抵押期间该资产标记已抵押，不可减持） */
  collateralAssetId?: string;
  collateralAssetName?: string;
  /** 抵押物评估价值 */
  collateralValue?: number;
  /** 按月还款时的上次扣款月份 YYYY-MM */
  lastMonthlyPaidYm?: string;
  /** 备注/事由 */
  note?: string;
  /** 上次计息日期 YYYY-MM-DD */
  lastAccruedDate: string;
};

/** 待确认借条提议（双方通过“提议 -> 确认”生成合约） */
export type IouProposal = {
  id: string;
  /** 提议发起方账户 ID */
  proposerAccountId: string;
  proposerName: string;
  /** 出借方账户 ID */
  lenderAccountId: string;
  lenderName: string;
  /** 借款方账户 ID */
  borrowerAccountId: string;
  borrowerName: string;
  /** 阶段 A 多用户隔离：参与方规范实体 ID 列表 */
  participantIds?: string[];
  principal: number;
  annualRate: number;
  termDays: number;
  repaymentMode: RepaymentMode;
  note: string;
  status: "pending" | "accepted" | "declined";
  createdAt: string;
  /** 关联聊天消息 ID */
  messageId?: string;
};

/** 股票持仓项 */
export type StockHolding = {
  code: string;
  name: string;
  /** 持有股数（正整数） */
  shares: number;
  /** 成本均价（元/股，保留 2 位小数） */
  avgCost: number;
  /** 今日已交易次数（用于单股每日交易次数防刷上限） */
  todayTradeCount?: number;
  todayTradeDate?: string;
};

/** 提示词事件小段触发记录（不超过 60 字） */
export type FinancePromptEventNote = {
  kind: FinanceEventKind;
  date: string;
  /** 简短事实描述（≤ 55 字） */
  fact: string;
};

/** 每个账户的金融热数据：存在 fin:<id>，目标 ≤ 6KB */
export type AccountFinanceHot = {
  accountId: string;
  /** 银行卡列表（主卡对应活期合约） */
  bankCards: BankCardItem[];
  /** 合约列表（活期 ≤ 1，定期 ≤ 5，贷款 ≤ 3，借条 ≤ 5） */
  contracts: FinanceContract[];
  /** 待处理借条提议 */
  iouProposals: IouProposal[];
  /** 股票持仓列表 */
  holdings: StockHolding[];
  /** 信用印象：好 / 一般 / 差（由逾期记录推导，随无逾期时间缓慢恢复） */
  creditImpression: CreditImpression;
  /** 历史累计逾期次数（用于推导信用印象） */
  overdueHistoryCount: number;
  /** 最近一次发生逾期的日期 YYYY-MM-DD */
  lastOverdueDate?: string;
  /** 投资风格 */
  investmentStyle: InvestmentStyle;
  /** 设置项 */
  settings: {
    /** 活期自动补扣（默认 true：现金不足以付账单或吃饭时从活期补扣） */
    autoCoverFromDemand: boolean;
  };
  /** 最近的金融事件提示（供聊天提示词注入 ≤60 字事件段） */
  recentEvents: FinancePromptEventNote[];
  /** 客户经理最近一次咨询问答缓存（仅点开咨询时调 AI） */
  managerAdviceCache?: {
    question: string;
    answer: string;
    at: string;
  };
  /** 上次惰性结算日期 YYYY-MM-DD */
  lastSettledDate: string;
  /** 上次活期月度结息月份 YYYY-MM */
  lastInterestSettledYm: string;
  updatedAt: string;
};

// ── 阶段 B：公司注册表（fin:co，单条 < 300B，总数上限 60） ─────────────────────────────

export type CompanyScale = "individual" | "micro" | "medium" | "large" | "group";

export type CompanyRegistryEntry = {
  id: string;
  name: string;
  industry: string;
  scale: CompanyScale;
  /** 老板类型与标识（"user" | "char:<id>" | "npc:<name>"） */
  ownerId: string;
  ownerName: string;
  /** 老板持股比例（0.01 ~ 1.0，如 0.65 表示 65%） */
  ownerStake: number;
  /** 公司整体估值/市值（整数元；上市公司 = 股价 * 总股本） */
  valuation: number;
  isListed: boolean;
  /** 上市股票代码（如 "JY001"，代码生成保证不重复） */
  stockCode?: string;
  /** 总股本（上市公司专用，用于市值 = 股价 × 总股本） */
  totalShares?: number;
  /** 可选：该 NPC 公司关联的角色账户 ID（如 "char:xxx"） */
  relatedCharacterId?: string;
};

/** 角色及附带 NPC 公司的永久详情档案（独立冷存储 fin:codetail:<id>，手动刷新后覆盖旧数据） */
export type CompanyDetailArchive = {
  companyId: string;
  summary: string;
  mainBusiness: string;
  financialStatus: string;
  leadershipStyle: string;
  recentEvents: string[];
  headquarters?: string;
  foundedYear?: string;
  employeeScale?: string;
  generatedAt: string;
};

export type CompanyRegistryState = {
  /** 上市门槛（默认 "large"：达到大型或集团才允许上市） */
  listingMinScale: CompanyScale;
  companies: CompanyRegistryEntry[];
  updatedAt: string;
};

// ── 阶段 C：股票市场（fin:mkt，池子封顶 20 只，目标 ≤ 10KB） ─────────────────────────────

export type StockItem = {
  code: string;
  name: string;
  industry: string;
  /** 是否为锚点股（来自注册表已上市公司，永不换血退市） */
  isAnchor: boolean;
  companyId?: string;
  ownerId?: string;
  ownerName?: string;
  /** 总股本 */
  totalShares: number;
  /** 当前股价（保留 2 位小数） */
  price: number;
  /** 昨日收盘价 */
  prevClose: number;
  /** 近 30 日收盘价序列（紧凑保留最多 30 个数字） */
  history30: number[];
  /** 趋势倾向（-0.03 ~ +0.03，代码夹取） */
  trendBias: number;
  /** 热度（1 ~ 100） */
  heat: number;
  /** 简报缓存（点开详情时按需生成，缓存 3 天） */
  brief?: string;
  /** 最近新闻标题列表（最多 2 条） */
  news?: string[];
  briefCachedAt?: string;
};

export type StockMarketState = {
  /** 池子容量上限（默认 20） */
  maxPoolSize: number;
  /** 交易手续费率（默认 0.001 = 0.1%） */
  feeRate: number;
  /** 同一只股票每日买卖次数上限（默认 10 次） */
  dailyTradeLimitPerStock: number;
  /** 上次行情更新日期 YYYY-MM-DD */
  lastPriceDate: string;
  /** 本次打开会话是否已触发过 price 事件 */
  lastSessionTag?: string;
  stocks: StockItem[];
  updatedAt: string;
};

// ── 独立金融 AI 接口设置（联动「设置 → API 设置」） ─────────────────────────────

export type FinanceApiBindConfig = {
  /** "follow_chat" = 跟随聊天默认 API；"custom" = 指定「设置 → API 设置」里的某条 API 配置 */
  mode: "follow_chat" | "custom";
  apiConfigId?: string;
  /** 可选覆盖模型名（留空则使用该 API 配置的默认模型） */
  modelOverride?: string;
};

// ── v2 新增：NPC 轻量副卡额度池、全局金融规则设置、一致性审计与备份 ─────────────────────────────

export type NpcQuotaPoolLedgerItem = {
  id: string;
  t: string;
  a: number;
  n: string;
  c: string;
};

/** NPC 签发的轻量额度池副卡（绝不为 NPC 开完整账户，只存额度/已用/重置日/状态与最近消费） */
export type NpcQuotaPoolCard = {
  id: string;
  /** 脱敏卡号 */
  cardNumber: string;
  /** 发卡 NPC 称呼（如 "父亲"、"集团财务部"、"家族信托"） */
  issuerNpcName: string;
  /** 发卡关系（如 "家族额度卡"、"公司公务卡"、"配偶卡"） */
  issuerRelation: string;
  /** 持卡人规范账户 ID（如 "char:<id>" 或 "user" / "user:<id>"） */
  holderAccountId: string;
  holderName: string;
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
  status: "active" | "frozen";
  createdAt: string;
  /** 最近消费记录（最多 6 条，保持体积紧凑） */
  recentEntries?: NpcQuotaPoolLedgerItem[];
};

export type RichCardCountTendency = "few" | "normal" | "many";
export type SubCardAuditTendency = "off" | "low" | "normal" | "high";
export type AuditFailureStrategy = "regenerate" | "fallback";

/** 金融系统 v2 全局可调配置：存在 fin:settings */
export type FinanceGlobalSettings = {
  /** 富人卡数量倾向：few=少 / normal=正常 / many=多 */
  richCardTendency: RichCardCountTendency;
  /** 大额转账阈值（元）：超过此金额强制走银行卡渠道，默认 5000 */
  largeTransferThreshold: number;
  /** 是否在画像生成时启用副卡网生成 */
  enableSubCardNetwork: boolean;
  /** 是否允许在生成时出现私房卡 */
  enablePrivateStashCard: boolean;
  /** 历史月度汇总合成月数（3~6，默认 4） */
  historySummaryMonths: number;
  /** 副卡查岗世界事件触发倾向 */
  subCardAuditTendency: SubCardAuditTendency;
  /** 一致性审计修复后仍失败时的行为 */
  auditFailureStrategy: AuditFailureStrategy;
  updatedAt: string;
};

export type FinanceAuditIssue = {
  code: string;
  severity: "warn" | "error";
  message: string;
};

export type FinanceAuditReport = {
  ok: boolean;
  issues: FinanceAuditIssue[];
  repaired: boolean;
  repairsApplied: string[];
};

export type AccountFinanceBackupSnapshot = {
  backupId: string;
  accountId: string;
  createdAt: string;
  reason: string;
  hotJson: string | null;
  coldJson: string | null;
  finJson: string | null;
  npcCardsJson: string;
};
