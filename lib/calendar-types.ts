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

/** 嵌套在主日程块内的子步骤（同一件事合并为 1 条主日程，地图与状态按子步骤自动推进） */
export type CalendarScheduleSubStep = {
  startTime: string; // HH:MM
  endTime: string;   // HH:MM
  title: string;
  location?: string;
  locationNodeId?: string;
  fromNodeId?: string;
  toNodeId?: string;
  fromLocationName?: string;
  toLocationName?: string;
  activityState?: import("./world-schedule-types").WorldActivityState;
  availability?: CalendarAvailability;
};

/** 主事件内部的子过程（例如“吃午饭”内的开车前往→买午餐→开车回家→吃饭），点开日程按当前时间渐进查看 */
export type CalendarScheduleSubStep = {
  startTime: string; // HH:MM
  endTime: string;   // HH:MM
  title: string;
  location?: string;
  locationNodeId?: string;
  activityState?: import("./world-schedule-types").WorldActivityState;
  fromNodeId?: string;
  toNodeId?: string;
  fromLocationName?: string;
  toLocationName?: string;
};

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
  /** 世界层时间线：嵌套事件集子步骤（如「吃午饭」内含开车去→买午餐→开车回→吃饭，点开按当前时间渐进查看） */
  subSteps?: CalendarScheduleSubStep[];
  /** 角色生活引擎：嵌套事件集子步骤（同一主事件不重复调 AI，点开按当前时间渐进显示） */
  subSteps?: CalendarScheduleSubStep[];
  /** 世界层时间线：精确开始/结束 ISO 时间戳（可选，缺失时由 date + startTime/endTime 推算） */
  startAt?: string;
  endAt?: string;
  /** 世界层时间线：绑定的地点节点 ID（对应面对面地图 MapPlace.id 或常去节点 ID） */
  locationNodeId?: string;
  /** 世界层时间线：移动块的起点/终点节点 ID（仅 activityState="moving" 时使用） */
  fromNodeId?: string;
  toNodeId?: string;
  fromLocationName?: string;
  toLocationName?: string;
  /** 世界层时间线：同行者列表（角色名 / 角色ID / NPC名） */
  companions?: string[];
  /** 世界层时间线：活动核心状态（在家/外出/移动中/睡觉/工作/其他） */
  activityState?: import("./world-schedule-types").WorldActivityState;
  /** 世界层时间线：可空事件标签（校验限幅后推入世界事件总线） */
  eventTag?: import("./world-schedule-types").WorldScheduleEventTag | null;
  /** 世界层时间线：日程块来源（滚动生成/聊天修改/剧情/续约/降级/离线补账/手动） */
  blockSource?: import("./world-schedule-types").WorldBlockSource;
  /** 世界层时间线：稳定状态预计自然结束时间（用于零 AI 调用续约判断） */
  stableUntil?: string;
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
