export const CHAT_MESSAGE_NOTICE_EVENT = "ai-chat-message-notice";
export const CHAT_OPEN_SESSION_EVENT = "ai-chat-open-session";

export type ChatMessageNoticeDetail = {
  sessionId: string;
  body: string;
  senderName?: string;
  avatar?: string | null;
  isGroup?: boolean;
  /** 目标会话归属的主用户裸 ID（多用户隔离：点击通知跳转前用于校验并自动切换身份） */
  ownerUserId?: string | null;
  /** 目标会话归属的小号 ID（null/缺省表示主号） */
  chatAccountId?: string | null;
  /** 提示音设置的“测试弹窗”：即使正在查看该会话也照样弹出横幅 */
  isTest?: boolean;
};

export type ChatOpenSessionDetail = {
  sessionId: string;
  ownerUserId?: string | null;
  chatAccountId?: string | null;
  /** true 时若当前活跃用户与目标会话所属用户不一致，自动静默切换后再进入会话 */
  alignScope?: boolean;
};

export function dispatchChatMessageNotice(detail: ChatMessageNoticeDetail): void {
  if (typeof window === "undefined") return;
  const body = detail.body.trim();
  if (!detail.sessionId || !body) return;
  window.dispatchEvent(new CustomEvent(CHAT_MESSAGE_NOTICE_EVENT, {
    detail: { ...detail, body },
  }));
}

// 打开联系人 tab 的「添加朋友」页并预载指定角色资料（名片点击添加）
export const CHAT_OPEN_ADD_CONTACT_EVENT = "ai-chat-open-add-contact";

export function dispatchOpenAddContact(characterId: string): void {
  if (typeof window === "undefined" || !characterId) return;
  window.dispatchEvent(new CustomEvent(CHAT_OPEN_ADD_CONTACT_EVENT, { detail: { characterId } }));
}
