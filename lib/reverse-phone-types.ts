import type { ChatScopeState } from "./chat-scope-storage";

export const REVERSE_APPS = {
  chat: "聊天",
  mail: "邮箱",
  xiaohongshu: "小红书",
  shopping: "购物",
  wallet: "钱包",
  finance: "金融中心",
  browser: "浏览器",
  reading: "阅读",
  favorites: "我的收藏",
} as const;
export type ReverseApp = keyof typeof REVERSE_APPS;
export type AccessMode = "open" | "locked" | "hidden";
export type ReverseXiaohongshuPermissions = {
  /** 1. 允许修改我的资料 */
  editProfile: boolean;
  /** 2. 允许替我发布图文/视频笔记 */
  publishNote: boolean;
  /** 3. 允许替我发表评论 / 回复 */
  comment: boolean;
  /** 4. 允许替我关注 / 取关 */
  follow: boolean;
  /** 5. 允许替我回复私聊 / 群聊 */
  message: boolean;
  /** 6. 允许执行高危操作（删除评论、删除私聊、拉黑/取消拉黑、退出或解散群聊） */
  dangerous: boolean;
};
export type ReversePermissions = {
  modes: Record<ReverseApp, AccessMode>;
  chat: { targets: string[] | null; reply: boolean; remark: boolean; assets: boolean; balance: boolean };
  mail: { reply: boolean };
  xiaohongshu: ReverseXiaohongshuPermissions;
  shopping: { cart: boolean; orders: boolean };
  wallet: { transfer: boolean };
  finance: { transfer: boolean };
  browser: { history: boolean; bookmarks: boolean };
};
export type ReverseAutomation = {
  invitation: boolean; proactive: boolean; stealth: boolean;
  timing: "fixed" | "random"; intervalHours: number; minGapHours: number; weeklyLimit: number;
  startsAt: string; endsAt: string;
};
export type ReverseOverride = {
  automation?: Partial<ReverseAutomation>;
  modes?: Partial<ReversePermissions["modes"]>;
  chat?: Partial<ReversePermissions["chat"]>;
  mail?: Partial<ReversePermissions["mail"]>;
  xiaohongshu?: Partial<ReverseXiaohongshuPermissions>;
  shopping?: Partial<ReversePermissions["shopping"]>;
  wallet?: Partial<ReversePermissions["wallet"]>;
  finance?: Partial<ReversePermissions["finance"]>;
  browser?: Partial<ReversePermissions["browser"]>;
};
export type ReverseSettings = { automation?: ReverseAutomation; unified: ReversePermissions; characters: Record<string, ReverseOverride>; showTouch: boolean };
export type ReverseScope = ChatScopeState & { identityId: string | null; userName: string; userAvatar?: string; key: string };
export type BrowserEntry = { id: string; kind: "history" | "bookmarks"; title: string; url: string; description: string; updatedAt: string };
export type ReverseTask = { id: string; kind: "desktop" | "app" | "conversation" | "assets" | "favorite"; app?: ReverseApp; targetId?: string; favoriteNavigation?: string; state: "pending" | "done" | "skipped"; result?: ReverseResult | ChatDecision };
export type ReverseEvent = { id: string; at: string; kind: "view" | "speech" | "action" | "control"; text: string };
export type ReverseSession = {
  characterAvatar?: string;
  replayFrameCount?: number;
  origin?: "manual" | "dialogue" | "stealth";
  replay?: { at: number; html: string; speech: string; loading: string; app: string; touch?: { x: number; y: number; visible: boolean; pressed: boolean } }[];
  id: string; characterId: string; characterName: string; scope: ReverseScope; createdAt: string; updatedAt: string;
  status: "running" | "paused" | "stopped" | "completed"; tasks: ReverseTask[]; events: ReverseEvent[];
  inviteMessageId?: string; inviteSessionId?: string; accepted?: boolean; invitation?: { accepted: boolean; reaction: string }; error?: string;
};
export type ReverseChatControl = { page: "messages" | "me" | "wallet"; sessionId?: string; draft?: string; typing?: boolean; sending?: boolean };
export type ChatDecision = { action: "none" | "reply" | "remark" | "both"; reaction: string; remark: string; reply: string; farewell?: string };
export type ReverseStep = { target: string; speech: string };
export type ReverseTransferProposal = {
  channel: "wallet" | "bank_card";
  amount: number;
  fromCardId?: string;
  note?: string;
};
export type ReverseMailReplyProposal = {
  threadId: string;
  body: string;
  subject?: string;
};
export type ReverseXiaohongshuActionProposal =
  | {
      kind: "edit_profile";
      accountId?: string;
      nickname?: string;
      bio?: string;
      ipLocation?: string;
      gender?: string;
      speech?: string;
    }
  | {
      kind: "publish_note";
      noteType?: "post" | "video";
      title: string;
      body: string;
      tags?: string[];
      videoScenes?: Array<{ visualDesc: string; subtitle: string; cameraAction?: string }>;
      bgmTitle?: string;
      speech?: string;
    }
  | {
      kind: "toggle_like";
      noteId: string;
      speech?: string;
    }
  | {
      kind: "toggle_save";
      noteId: string;
      speech?: string;
    }
  | {
      kind: "add_comment";
      noteId: string;
      text: string;
      replyToCommentId?: string;
      speech?: string;
    }
  | {
      kind: "delete_comment";
      noteId: string;
      commentId: string;
      speech?: string;
    }
  | {
      kind: "toggle_follow";
      accountId: string;
      follow: boolean;
      speech?: string;
    }
  | {
      kind: "toggle_block";
      accountId: string;
      block: boolean;
      speech?: string;
    }
  | {
      kind: "send_dm";
      threadId?: string;
      peerAccountId?: string;
      text: string;
      speech?: string;
    }
  | {
      kind: "delete_dm_message";
      threadId: string;
      messageId: string;
      speech?: string;
    }
  | {
      kind: "delete_dm_thread";
      threadId: string;
      speech?: string;
    }
  | {
      kind: "send_fan_group_message";
      groupId: string;
      text: string;
      speech?: string;
    }
  | {
      kind: "leave_fan_group";
      groupId: string;
      speech?: string;
    }
  | {
      kind: "dissolve_fan_group";
      groupId: string;
      speech?: string;
    };
export type ReverseResult = {
  navigation?: ReverseResult;
  expanded?: ReverseResult;
  reaction?: string;
  order?: ReverseApp[];
  sessions?: string[];
  steps?: ReverseStep[];
  amount?: number;
  transfer?: ReverseTransferProposal;
  mailReply?: ReverseMailReplyProposal;
  mailReplies?: ReverseMailReplyProposal[];
  xhsActions?: ReverseXiaohongshuActionProposal[];
  payCartIds?: string[];
  payOrderIds?: string[];
  farewell?: string;
  accepted?: boolean;
};
export const REVERSE_OPEN_EVENT = "reverse-phone-open";
