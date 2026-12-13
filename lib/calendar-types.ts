export type CalendarOwnerType = "user" | "character";

export type CalendarColorKey =
  | "blue"
  | "green"
  | "amber"
  | "rose"
  | "violet"
  | "teal"
  | "slate"
  | "lilac";

export type CalendarAvailability = "available" | "busy" | "unreachable";

export type CalendarItemKind = "activity" | "chat" | "event" | "anchor" | "reminder";

export type CalendarImportanceTier = "routine" | "notable" | "major" | "milestone";

export type CalendarScheduleItem = {
  id: string;
  date: string;       // YYYY-MM-DD
  weekday: string;    // 周一 ~ 周日
  startTime: string;  // HH:MM
  endTime: string;    // HH:MM
  location: string;
  title: string;
  /** 事项 emoji 图标（可选，一个 emoji） */
  emoji?: string;
  colorKey: CalendarColorKey;
  source: "manual" | "generated";
  /** 角色生活引擎：该时段可触达性 */
  availability?: CalendarAvailability;
  /** 角色生活引擎：活动块类型（日常/与用户聊天/突发事件/实时决定锚点/约定备忘录） */
  kind?: CalendarItemKind;
  /** 角色生活引擎：重要程度（routine/notable 走 7 天遗忘曲线，major/milestone 永久留存并沉淀记忆） */
  importanceTier?: CalendarImportanceTier;
  /** 重大事项是否已自动总结并注入原生长期记忆或核心记忆 */
  memoryPromoted?: "long_term" | "core";
  /** 约定备忘来源（私聊/群聊/剧情/手动） */
  reminderSource?: "chat" | "group_chat" | "story" | "manual";
  /** 角色生活引擎：生活过程细节、拖尾或克制挣扎 */
  detail?: string;
  /** 角色生活引擎：经历该段活动时的自然语言情绪 */
  moodNote?: string;
  /** 角色生活引擎：地点层级（0 常去，1 新探索，2-4 临时出差/旅行） */
  placeTier?: 0 | 1 | 2 | 3 | 4;
  /** 角色生活引擎：是否为突发事件 */
  isSuddenEvent?: boolean;
  createdAt: string;
  updatedAt: string;
};

export type CalendarWeekPlan = {
  id: string;
  ownerType: CalendarOwnerType;
  ownerId: string;
  weekStart: string; // YYYY-MM-DD, Monday
  items: CalendarScheduleItem[];
  updatedAt: string;
};
