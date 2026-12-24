// lib/mail-types.ts
// 邮箱 (mail) APP 核心类型定义：支持 Gmail 风格线索聚合、多用户严格隔离、
// 金融/世界时间线/购物 VIP 零 Token 自动推送，以及查手机/反查手机代回与拉黑破冰埋点。

export type MailFolder = "inbox" | "sent" | "drafts" | "trash" | "spam_blocked";

export type MailCategory = "primary" | "finance" | "work" | "promotions";

export const MAIL_CATEGORY_LABELS: Record<MailCategory, string> = {
  primary: "主要",
  finance: "金融账单",
  work: "工作通知",
  promotions: "购物推广",
};

export const MAIL_FOLDER_LABELS: Record<MailFolder, string> = {
  inbox: "收件箱",
  sent: "已发送",
  drafts: "草稿箱",
  trash: "垃圾箱",
  spam_blocked: "已拉黑/拦截",
};

/** 邮箱账号资料（用户主身份 / 聊天小号 / 角色） */
export type MailAccountProfile = {
  /** 规范账户 ID："user:<id>" | "char:<id>" | "alt:<id>" */
  ownerAccountId: string;
  /** 拟真邮箱地址，如 "lin.shen@lumina.mail" */
  address: string;
  displayName: string;
  signature?: string;
  /** true 表示用户手动改过，不再按默认规则覆盖 */
  customized?: boolean;
  updatedAt: string;
};

/** 邮件参与者（发件人/收件人） */
export type MailParticipant = {
  /** 规范实体 ID："user:<id>" | "char:<id>" | "alt:<id>" | "npc:<name>" | "sys:<source>" */
  entityId?: string;
  name: string;
  address: string;
  avatarText?: string;
  avatarColor?: string;
};

/** 代发/代回剧情埋点（供查手机与反查手机联动使用） */
export type MailProxyMeta = {
  /** user_as_char = 查手机时用户替角色发；char_as_user = 反查手机时角色替用户发 */
  mode: "user_as_char" | "char_as_user";
  /** 实际操作者实体 ID（如 "user:u1" 或 "char:c1"） */
  actualActorEntityId: string;
  actualActorName: string;
  /** 原邮箱主人是否已发现/对质过（剧情埋点状态） */
  discoveredByOwner?: boolean;
  discoveredAt?: string;
  /** 关联的查手机操作 ID 或反查会话 ID */
  operationId?: string;
};

export type MailOriginKind =
  | "normal"
  | "blacklist_reachout"
  | "finance_stock"
  | "finance_bill"
  | "finance_iou"
  | "world_finance"
  | "shop_vip"
  | "checkphone_migrated";

/** 单封邮件 */
export type MailMessage = {
  id: string;
  threadId: string;
  /** 跨双方邮箱关联同一场往来对话的共享键 */
  conversationKey: string;
  /** 该副本所属的邮箱账户（发送方与接收方各自落盘一份，天然隔离各自删除/星标/已读状态） */
  ownerAccountId: string;
  from: MailParticipant;
  to: MailParticipant[];
  subject: string;
  body: string;
  /** 列表首行预览（≤80字） */
  snippet: string;
  createdAt: string;
  isRead: boolean;
  isDraft?: boolean;
  /** 纯代码零 Token 生成的系统模板邮件（容量超限时优先裁剪） */
  isSystemTemplate?: boolean;
  originKind?: MailOriginKind;
  proxyMeta?: MailProxyMeta;
  /** 多用户硬隔离字段：若涉及某位主用户则绑定其规范实体 ID "user:<id>" */
  ownerUserId?: string;
  /** 所有规范参与方实体 ID（如 ["user:u1", "char:c1"]） */
  participantIds: string[];
};

/** 邮件会话线索（Gmail Thread） */
export type MailThread = {
  id: string;
  /** 跨双方邮箱关联同一场往来对话的共享键 */
  conversationKey: string;
  ownerAccountId: string;
  folder: MailFolder;
  category: MailCategory;
  subject: string;
  participants: MailParticipant[];
  snippet: string;
  messageCount: number;
  unreadCount: number;
  isStarred: boolean;
  hasDraft: boolean;
  hasProxyMessage: boolean;
  isBlacklistReachout?: boolean;
  /** 纯系统模板线索标记（容量超限时优先淘汰） */
  isSystemOnly?: boolean;
  /** 关联来源引用（金融卡/借条/股票/VIP店铺等） */
  sourceRef?: { kind: string; refId: string };
  /** 多用户硬隔离：该线索涉及的主用户规范实体 ID（角色给用户A发的邮件/草稿仅 user:A 可见） */
  ownerUserId?: string;
  participantIds: string[];
  createdAt: string;
  updatedAt: string;
};

/** 邮箱存储概览 */
export type MailboxStats = {
  totalThreads: number;
  totalMessages: number;
  unreadInbox: number;
  starredCount: number;
  draftCount: number;
  maxMessages: number;
  maxThreads: number;
};

/** 筛选参数 */
export type MailQueryFilter = {
  folder?: MailFolder | "starred" | "all";
  category?: MailCategory | "all";
  search?: string;
};
