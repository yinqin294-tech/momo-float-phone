export type Character = {
  id: string;
  name: string;
  avatar: string | null; // data URL 或外部 URL
  /** 聊天 APP 专用头像；不会修改角色卡，也不会影响剧情等其他 APP。 */
  chatAvatar?: string | null;
  /** 是否在聊天 APP 中启用专用头像；关闭后恢复跟随角色卡头像。 */
  chatAvatarEnabled?: boolean;
  persona: string;       // 人设
  briefPersona?: string; // 简量版人设：注入到同世界有关系角色的「角色关系」marker，供对方了解 TA（防 OOC）
  briefPersonaUpdatedAt?: string; // 简介生成时间；早于 updatedAt 时编辑器提示「设定已更新，建议重新生成」
  wechatID?: string;     // 手机号格式的微信号
  personality?: string;    // 角色性格
  timeZone?: string;       // IANA 时区，例如 America/New_York；空值表示跟随系统时间
  tags?: string[];
  createdAt: string;
  updatedAt: string;

  // 画布坐标与渲染属性
  canvasX?: number;
  canvasY?: number;
  canvasRot?: number;
  canvasZIndex?: number;
  polaroidStyle?: number; // 用户选择的拍立得样式索引
  polaroidSize?: "random" | "small" | "medium" | "large";
  polaroidImageX?: number;
  polaroidImageY?: number;
  polaroidImageZoom?: number;

  /** 世界层·阶段 B：NPC 地图与联动设定（可选，不填则按普通角色处理） */
  npcConfig?: CharacterNpcConfig;
};

/** 固定 NPC / 主要 NPC 的地图联动规则（本地规则，零 AI 调用） */
export type CharacterNpcKind = "fixed" | "major";

export type CharacterNpcFollowRule = "none" | "work" | "home" | "on_call" | "companion";

export type CharacterNpcConfig = {
  /** 是否以 NPC 规则参与世界地图联动 */
  enabled: boolean;
  /** fixed=固定地点按营业时间出现；major=读取关联角色日程派生位置 */
  npcKind: CharacterNpcKind;
  /** 关联的主角色 ID（主要 NPC 跟随该角色的日程） */
  relatedCharacterId?: string;
  /** 与关联角色的关系（如：助理、保姆、司机、父母、朋友、店长） */
  relationToChar?: string;
  /** 跟随规则：work=跟工作地、home=驻守其住处、on_call=随叫随到、companion=日程同行时现身、none=仅按默认地点 */
  followRule?: CharacterNpcFollowRule;
  /** 默认地点节点 ID（对应面对面地图标点） */
  defaultLocationNodeId?: string;
  /** 默认地点名称（无节点 ID 或跨地图时按名称匹配） */
  defaultLocationName?: string;
  /** 营业时间（HH:MM ~ HH:MM，支持跨午夜如 20:00~02:00；主要用于固定 NPC） */
  businessHours?: {
    start: string;
    end: string;
  };
  /** 是否能触发剧情（供后续剧情联动作为入口判定） */
  canTriggerStory?: boolean;
};

export type CanvasBgItem = {
  id: string;
  type: 'a4' | 'yellow-note' | 'blue-note' | 'torn' | 'grid' | 'scrap';
  x: number;
  y: number;
  rot: number;
  zIndex: number;
  worldId?: string; // 所属世界画布；缺省 = 默认世界（存量数据零迁移）
};
