// lib/chat-storage.ts

import {
    chatDb,
    initChatDb,
    dbPutMessage, dbDeleteMessage, dbDeleteMessagesBySession, dbDeleteMessagesByIds,
    dbPutMessages, dbPutSessions, dbPutContacts, dbDeleteSession,
    dbReplaceContacts, dbReplaceSessions, dbBulkPutMessages,
} from "./chat-db";
import { loadUserIdentities, resolveUserIdentity } from "./settings-storage";
import { loadCharacters, saveCharacters } from "./character-storage";
import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import { emitChatPluginEvent, runChatPluginTransformSync } from "./chat-plugin-hooks";
import { parseAIResponse } from "./rich-message-parser";
import { extractTextToolDirectiveText } from "./text-tool-protocol";
import { findUserAvatarChangeIntent, inferAvatarDecisionFromReply } from "./chat-avatar-intent";
import {
    getActiveChatActor,
    getActiveUserEntityId,
    loadChatScope,
    resolveChatAccountUserIdentity,
    resolveDefaultUserIdForCharacter,
} from "./chat-scope-storage";
import {
    dedupeEntityIds,
    extractOwnerUserEntityIds,
    extractRawUserId,
    makeAltEntityId,
    makeCharEntityId,
    makeUserEntityId,
    parseEntityId,
    resolveOwnerUserEntityId,
} from "./entity-id";
import {
    filterSessionsForObserver,
    gateSessionMessagesForObserver,
    resolveSessionOwnership,
    type DataObserver,
    type VisibilityDecision,
} from "./data-access";
import { preserveChatMessagesToShortTermMemory } from "./short-term-memory-preserve";
import { getChatLivingRelationState, resolveLivingRelationScopeId } from "./chat-living-state";
import type { Character } from "./character-types";
import type { ChineseThinkingPromptLength } from "./chinese-thinking-prompt";

export const DEFAULT_VISION_IMAGE_PROMPT_LIMIT = 1;
export const MAX_VISION_IMAGE_PROMPT_LIMIT = 20;
export const CHAT_INITIAL_VISIBLE_MESSAGE_COUNT = 50;
export const CHAT_LOAD_MORE_MESSAGE_COUNT = 30;

export function normalizeVisionImagePromptLimit(value: unknown): number {
    if (value === undefined || value === null || value === "") return DEFAULT_VISION_IMAGE_PROMPT_LIMIT;
    const parsed = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(parsed)) return DEFAULT_VISION_IMAGE_PROMPT_LIMIT;
    return Math.max(0, Math.min(MAX_VISION_IMAGE_PROMPT_LIMIT, Math.floor(parsed)));
}

export type ChatContact = {
    id: string; // unique contact id
    characterId: string; // links to global character in character-storage.ts
    /** 阶段 B2 多用户隔离：该联系人归属的主用户实体 ID（"user:<id>"）；旧数据缺省回退角色默认绑定用户 */
    ownerUserId?: string;
    nickname?: string;
    addedAt: string; // ISO date
};

export type ChatSession = {
    id: string;
    contactId: string;
    /** 独立聊天小号作用域；缺省表示主号。 */
    chatAccountId?: string;
    userNickname?: string;
    lastMessageId?: string;
    lastMessagePreview?: string;
    unreadCount: number;
    updatedAt: string; // ISO date
    isPinned: boolean;
    /** 允许该私聊角色在强烈希望见面时自主创建并进入线下剧情分线。默认关闭。 */
    allowForcedOfflineStory?: boolean;
    storyAutomation?: Partial<import("./chat-automation").StoryAutomation>;
    backgroundImage?: string; // Add support for custom background
    /** 仅当前私聊里展示的用户头像；不修改用户身份、主页或其他会话 */
    userAvatarOverride?: string;
    /** 仅当前私聊里展示的角色头像；不修改角色资料、剧情、动态或其他会话 */
    characterAvatarOverride?: string;
    /** 用户更换当前会话头像后是否通知角色。未设置时默认开启 */
    notifyCharacterOnUserAvatarChange?: boolean;
    /** 角色给用户设置的私聊备注；会显示在“查手机”的真实私聊列表中。 */
    characterRemarkForUser?: string;
    /** 角色给用户备注的最后更新时间。 */
    characterRemarkForUserUpdatedAt?: string;
    /** 用户修改“给TA备注”后是否立即通知角色并触发回应；默认关闭。 */
    notifyCharacterOnAliasChange?: boolean;
    autoReplied?: boolean; // Whether the initial greeting auto-reply has been triggered
    alias?: string;
    reversePhoneRemarkOperations?: string[];
    videoBackground?: string;
    /** 视频通话的可见动作描述，按会话保存。未设置时关闭。 */
    videoCallActions?: boolean;
    voiceBackground?: string;
    isBlacklisted?: boolean;
    customCSS?: string;
    isMuted?: boolean;
    bilingualTranslationEnabled?: boolean;
    collapseBilingualTranslation?: boolean;
    /** 丢弃角色输出的无效表情包（名称不在角色表情包与内置表情中时直接滤除该消息） */
    discardInvalidStickers?: boolean;
    bilingualTranslationPrompt?: string;
    offlineBilingualTranslationPrompt?: string;
    nativeExpandedToolSourceIds?: string[];
    visionImagePromptLimit?: number;
    /** false 表示当前私聊明确覆盖全局最近图片数量；旧会话默认跟随已设置的全局值 */
    visionImagePromptLimitUsesGlobal?: boolean;
    /** 流式生成（线上）：开启后该会话的线上 AI 回复边生成边显示（默认关，保持原整段请求行为） */
    streamOnline?: boolean;
    /** 线上聊天附加中文角色独白提示词，使用现有思考展示区；默认关闭。 */
    chineseThinkingPromptEnabled?: boolean;
    /** 展示用中文独白的目标字数；未设置时约 100 字。 */
    chineseThinkingPromptLength?: ChineseThinkingPromptLength;
    /** 流式生成（线下）：开启后该会话的线下 AI 回复边生成边显示（默认关，保持原整段请求行为） */
    streamOffline?: boolean;
    /** 聊天界面风格：classic=经典普通，imessage=苹果拟态 */
    chatUiStyle?: "classic" | "imessage";
    /** 美化预设：classic=经典实色，glass=拟态半透玻璃 */
    beautyPreset?: "classic" | "glass";
    /** 兼容旧版开关 */
    glassBubblesEnabled?: boolean;
    /**
     * 线下摘要自动补提：模型没写 <summary> 时再发一次小请求让它补。默认开；
     * 关掉就只调一次 API，那一轮没摘要（不进短期记忆的事件流）。按次计费的接口想省一半调用时关它。
     */
    offlineSummaryRetry?: boolean;
    /**
     * 角色专属提示音（私聊聊天信息里设置）。按种类覆盖全局聊天信息里的同名配置：
     * 会话里显式设置的字段优先，其余（音频来源、子开关等）继承全局；群聊暂无设置入口。
     */
    sounds?: ChatSoundsConfig;
    // Group chat fields
    isGroup?: boolean;
    groupName?: string;
    participantIds?: string[]; // characterId array
    groupVideoBackgrounds?: Record<string, string>; // characterId|"self" → image ID
    // Group admin fields ("self" = the user)
    groupOwnerId?: string; // "self" | characterId; legacy groups default to "self", spectator groups to first member
    groupAdminIds?: string[]; // characterId | "self"
    groupMutes?: Record<string, string>; // (characterId | "self") → mute expiry ISO
    allowAdminActionsOnUser?: boolean; // characters may kick/mute the user (default off)
    isSpectator?: boolean; // 围观群：用户不在群内，只能生成/线下
    // 阶段 A 多用户隔离：会话级真实参与方与归属主用户（新会话自动写入；旧会话读取时自动回退默认绑定用户）
    /** 规范实体参与方列表（如 ["user:id1", "char:c1"] 或 ["alt:a1", "char:c1"]；群聊可混合 user/alt/char/npc） */
    entityParticipantIds?: string[];
    /** 涉及的主用户规范实体 ID 列表（小号马甲自动归属到所属主用户） */
    ownerUserIds?: string[];
    /** 创建该会话的主用户规范实体 ID（"user:<id>"） */
    createdByUserId?: string;
    /** 阶段 B2 多用户隔离：单聊对端类型，缺省为 "character"，用户间私聊为 "user"（contactId 为对方 "user:<id>"） */
    peerKind?: "character" | "user";
};

export type ChatMessageStatus = "sending" | "sent" | "read" | "failed" | "rejected";
export type ChatMessageRole = "user" | "assistant" | "system" | "tool";

export type StateValue = { name: string; value: number };
export type NativeToolCallRecord = { id: string; name: string; args: Record<string, unknown>; thoughtSignature?: string };
export type NativeToolResultRecord = { toolCallId: string; name: string; content: string };

export type ChatMessage = {
    id: string;
    sessionId: string;
    role: ChatMessageRole;
    content: string;
    status: ChatMessageStatus;
    createdAt: string; // ISO date
    order?: number; // Stable per-session display order
    responseBatchId?: string; // Assistant raw-response batch id
    rawResponseText?: string; // Assistant raw response before parsing/splitting
    responseRoundId?: string; // Group-chat whole-round id shared across all bubbles in one assistant turn
    toolExecutionId?: string; // Links visible tool attachments to their persisted tool result
    editableResponseText?: string; // Processed text shown in the reply editor
    isRetracted?: boolean;
    listeningContext?: import("./music-listening").MusicListeningContext;
    mediaType?: "image" | "audio" | "video"
        | "red_packet" | "transfer" | "location"
        | "poke" | "sticker" | "quote" | "dice"
        | "voice_call" | "video_call"
        | "meeting_invite"
        | "accept_red_packet" | "decline_red_packet" | "accept_transfer" | "decline_transfer"
        | "payment_request" | "accept_payment_request" | "decline_payment_request"
        | "iou" | "accept_iou" | "decline_iou" | "forgive_iou"
        | "listening_invite" | "music" | "music_share" | "music_notify" | "music_not_found"
        | "xiaohongshu_note_share"
        | "moment_share"
        | "shop_product_share"
        | "novel_share"
        | "gift"
        | "contact_card"
        | "app_card"
        | "tool_notice"
        | "tool_call"
        | "tool_result"
        | "memory_write_request"
        | "reading_discuss"
        | "system_instruction"
        | "group_admin_notice"
        | "group_chain"
        | "group_poll"
        | "media_file"
        | `plugin:${string}`; // 聊天插件自定义消息类型（由注册该 kind 的插件渲染气泡）
    origin?: "chat" | "reading_discuss" | "custom_app" | "custom_app_background" | "story_floating_phone";
    mediaUrl?: string;
    mediaData?: {
        reversePhoneOperationId?: string;
        characterPhoneOperationId?: string;
        personalNoteReactionId?: string;
        reversePhoneActorId?: string;
        amount?: number;          // 红包/转账金额
        count?: number;           // 红包个数
        label?: string;           // 红包留言/转账备注/照片描述/位置名/表情名
        locationAtlasId?: string;        // 位置所属面对面地图 ID
        locationAtlasName?: string;      // 位置所属面对面地图名
        locationPageId?: string;         // 位置所属地图页 ID
        locationPlaceId?: string;        // 位置对应面对面地点 ID
        locationX?: number;              // 位置逻辑 X 坐标 (0~1000)
        locationY?: number;              // 位置逻辑 Y 坐标 (0~1000)
        locationAddress?: string;        // 位置现实地址/方位
        locationDistrict?: string;       // 位置街区/楼层
        locationDistanceMeters?: number; // 与对方当前位置的自动计算距离（米）
        locationDistanceText?: string;   // 与对方当前位置的格式化距离文案
        locationDistanceTargetName?: string; // 测距对象名称（对方角色名或用户名）
        locationDistanceDetail?: string; // 测距说明（如「同地图直线距离」「跨国」）
        status?: "pending" | "opened" | "received" | "declined" | "expired" | "paid" | "canceled" | "accepted" | "forgiven" | "settled";  // 红包/转账/代付/借条状态
        iouProposalId?: string;   // 借条提议 ID
        iouContractId?: string;   // 借条生效后的合约 ID
        iouDirection?: "borrow" | "lend"; // 发送方的借贷方向：borrow=向对方借，lend=借给对方
        iouAnnualRate?: number;   // 借条年化利率（小数，0表示免息）
        iouTermDays?: number;     // 借条期限天数
        iouDueDate?: string;      // 借条到期日 YYYY-MM-DD
        iouRepaymentMode?: "lump_sum" | "monthly";
        iouLenderId?: string;
        iouLenderName?: string;
        iouBorrowerId?: string;
        iouBorrowerName?: string;
        quoteMessageId?: string;  // 引用消息 ID
        momentsCoverAttempted?: boolean;
        quotePreview?: string;    // 引用消息预览文本
        quoteRole?: ChatMessageRole; // 引用消息的 role
        stickerUrl?: string;      // 表情包图片路径
        diceFace?: number;        // 骰子点数（1-6），气泡翻滚后定格并与全屏动效一致
        pokeSender?: string;      // 拍一拍发起人名字
        pokeTarget?: string;      // 拍一拍目标名字
        contactCardName?: string; // 名片被推荐人名字（渲染时按推荐人同世界实时解析，未建档也可成卡）
        senderName?: string;      // 转账发起人显示名（群聊）
        recipientId?: string;     // 转账收款人角色 ID
        recipientName?: string;   // 转账收款人显示名
        claimedBy?: string[];     // 群红包已领取人名列表
        claimedAmounts?: Record<string, number>; // 拼手气红包：每人领取金额
        walletTransactionId?: string; // 发送红包/转账时扣款流水
        walletRefundTransactionId?: string; // 被拒收/退回时退款流水
        walletDepositTransactionId?: string; // 领取红包/转账时入账流水
        accountTxId?: string; // 真实账户系统统一交易 ID（转账/红包/礼物资金守恒）
        shoppingGiftId?: string; // 购物订单中的可送礼物实例 ID
        giftOrderId?: string;    // 礼物来源订单 ID
        giftItemId?: string;     // 礼物来源商品 ID
        giftName?: string;       // 礼物商品名
        giftMerchantLabel?: string; // 礼物来源商家
        giftPriceLabel?: string; // 礼物商品价格
        giftPreviewIcon?: string;// 礼物展示图标
        giftTone?: "ivory" | "mist" | "blush" | "graphite";
        giftDeliveredAt?: string;// 到货时间
        giftSentAt?: string;     // 送出时间
        paymentRequestId?: string; // 代付请求 ID
        shoppingOrderId?: string;  // 代付关联购物订单 ID
        paymentRequestAmountLabel?: string; // 代付金额展示
        paymentRequestItemsText?: string;   // AI 输出的代付商品文本
        paymentRequestItems?: Array<{
            title: string;
            detail: string;
            priceLabel: string;
            quantityLabel: string;
        }>;
        paymentRequestSummary?: string;
        paymentRequesterId?: string;
        paymentRequesterName?: string;
        paymentPayerId?: string;
        paymentPayerName?: string;
        paymentRequestedAt?: string;
        paymentResolvedAt?: string;
        paymentWalletTransactionId?: string;
        blackMarketTheaterLocalId?: string;
        blackMarketTheaterTemplateId?: string;
        blackMarketTheaterTitle?: string;
        blackMarketTheaterCodeName?: string;
        blackMarketTheaterRarity?: string;
        blackMarketTheaterSynopsis?: string;
        blackMarketTheaterGlyph?: string;
        blackMarketTheaterStartedAt?: string;
        claimer?: string;         // 领取/接受动作的执行人名
        owner?: string;           // 领取/接受动作的目标人名（谁发的红包/转账）
        adminAction?: "transfer_owner" | "set_admin" | "unset_admin" | "kick" | "invite" | "mute" | "unmute"; // 群管理操作类型
        adminActorName?: string;  // 群管理操作执行人显示名
        adminTargetName?: string; // 群管理操作目标显示名
        adminMuteMinutes?: number;// 禁言时长（分钟）
        blacklistEvent?: "block" | "unblock"; // 仿真拉黑系统事件类型（私聊：用户拉黑/解除拉黑角色）
        blacklistCharacterName?: string; // 拉黑事件发生时的角色名（用于事件详情与上下文）
        blacklistUserName?: string;      // 拉黑事件发生时的用户名（用于事件详情与上下文）
        musicCoverUrl?: string;
        musicTitle?: string;      // 音乐标题
        listeningInvite?: { roomId: string; initiator: "user" | "character"; response?: "accepted" | "declined"; title?: string; artist?: string; coverUrl?: string };
        listeningContext?: import("./music-listening").MusicListeningContext;
        lyricMode?: "share" | "quote";
        tapback?: string;
        tapbackBy?: "user" | "assistant";
        tapbacks?: import("./chat-tapback").GroupTapback[];
        musicArtist?: string;     // 音乐歌手
        xiaohongshuAuthor?: string;       // 小红书分享作者
        xiaohongshuTitle?: string;        // 小红书分享标题
        xiaohongshuBody?: string;         // 小红书分享正文
        xiaohongshuDescription?: string;  // 小红书分享图片/视频描述
        xiaohongshuNoteType?: "post" | "video";
        xiaohongshuTags?: string[];
        xiaohongshuImageAssetId?: string;
        xiaohongshuCoverIcon?: string;
        xiaohongshuTone?: string;
        momentShare?: import("./chat-share").MomentShareSnapshot;
        shopProductShare?: import("./shop-types").ShopProductShareSnapshot;
        novelShare?: import("./novel-types").NovelShareSnapshot;
        callDuration?: string;    // 通话时长（如 05:23）
        voiceDuration?: number;   // 语音条时长（秒）
        synthesizedFromText?: string; // 语音条当前音频对应的合成文本
        memoryContent?: string;   // 记忆写入内容
        memoryReason?: string;    // 记忆写入原因
        memoryImportance?: number;// 记忆写入重要性
        memoryRequestStatus?: "pending" | "approved" | "ignored";
        /** 角色发起的线下见面邀请。 */
        meetingInviteStatus?: "pending" | "accepted" | "declined";
        meetingInviteCharacterId?: string;
        meetingInviteCharacterName?: string;
        /** 角色本轮输出的邀请卡片原始字段，交给自定义 HTML 灵活渲染。 */
        meetingInviteRaw?: string;
        meetingInviteTitle?: string;
        meetingInviteDescription?: string;
        meetingInviteAcceptResponse?: string;
        meetingInviteDeclineResponse?: string;
        meetingInviteResolvedAt?: string;
        meetingInviteStorySessionId?: string;
        fileType?: "audio" | "image" | "video" | "file";
        fileName?: string;
        fileDuration?: number;
        useReferenceImage?: boolean; // AI photo tag: whether to send the character reference image to the generator
        /** Permission to use the bound user's face reference when the model-authored description says the user appears. */
        useUserReferenceImage?: boolean;
        imageGenerationMediaRef?: string;
        imageGenerationPrompt?: string;
        imageGenerationUsedReference?: boolean;
        imageGenerationStatus?: "pending" | "failed" | "generated";
        imageGenerationError?: string;
        mediaCompressedAt?: string;
        mediaCleanedAt?: string;
        readingBookTitle?: string; // 阅读讨论所属书名，用于 prompt 短期记忆边界
        appId?: string;
        appName?: string;
        appCardTitle?: string;
        appCardBody?: string;
        appCardSummary?: string;
        appCardTone?: string;
        appCardLayout?: Record<string, unknown>;
        appDirectiveId?: string;
        appDirectiveLabel?: string;
        appDirectiveArgs?: string[];
        appDirectiveRaw?: string;
        appSceneId?: string;
        appSceneTag?: string;
        appTags?: string[];
        appHistoryText?: string;
        appHistoryRole?: ChatMessageRole;
        avatarRecommendationForCharacterId?: string;
        avatarRecommendationStatus?: "pending" | "accepted" | "declined";
        /** 内部系统事件只在聊天流里显示一条小横条，不展示完整系统指令卡片。 */
        compactSystemInstruction?: boolean;
        /** 该内部系统事件需要作为私聊短期事件进入统一记忆时间线。 */
        shortTermMemoryEvent?: boolean;
        /** 撤回发起方与时间（用于区分用户撤回与角色短时撤回） */
        retractedBy?: "user" | "assistant";
        retractedAt?: string;
        /** 消息拒收方向（user_blocked_char=用户拉黑角色；char_blocked_user=角色拉黑用户） */
        rejectedDirection?: "user_blocked_char" | "char_blocked_user";
        /** 合法「已读不回」附带的静默状态栏/内心载体（无聊天气泡，不计入预览/未读数，不清除末尾用户消息「已读」态） */
        readOnlySilentStatus?: boolean;
        /** 群接龙 / 群投票活动 ID 与最新快照 */
        groupActivityId?: string;
        groupChain?: import("./group-activity").GroupChainRecord;
        groupPoll?: import("./group-activity").GroupPollRecord;
    };
    isTyping?: boolean; // temporary flag for UI rendering
    statusPanel?: string; // AI display-only status content from [状态栏] tags
    statusRegionMode?: "custom"; // 该消息生成时会话处于自定义状态栏模式（缺省=原生渲染）
    innerMonologue?: string; // AI inner monologue content from [内心] tags
    reasoningText?: string; // 模型思维链（reasoning/CoT）内容，挂在回复批次的第一条气泡上
    stateValues?: StateValue[]; // parsed character state values from inner monologue
    // 本轮回复实际输出的状态值（未合并历史）。undefined = 旧数据（渲染时回退到 stateValues）；
    // [] = 本轮明确没输出（内心卡片不显示状态面板）。stateValues 仍存合并快照供状态链读取。
    freshStateValues?: StateValue[];
    followUpIndex?: number; // which follow-up round produced this message (1 = first follow-up)
    nativeToolCalls?: NativeToolCallRecord[]; // assistant native function/tool calls for prompt replay
    nativeToolResult?: NativeToolResultRecord; // tool result paired with an assistant native tool call
    nativeToolReasoning?: string; // provider reasoning content required by some tool APIs
    nativeToolOpenRouterReasoningDetails?: unknown[]; // OpenRouter provider-private reasoning state for tool replay
    cloudSync?: {
        source: "weixin-cloud";
        botId?: string;
        externalId?: string;
        direction?: "inbound" | "outbound" | "local";
        syncedAt?: string;
        /** 云端主动回复对应的本地触发消息，用于跨时钟因果排序。 */
        replyAfterLocalMessageId?: string;
    };
    // Group chat fields
    senderCharacterId?: string; // which character sent this assistant message in a group chat
    senderName?: string; // cached display name to avoid repeated lookups
    // 阶段 A 多用户隔离：消息级真实发送者/接收者/参与方实体 ID（新消息自动写入，不再依赖固定 "user"）
    /** 发送者规范实体 ID（"user:<id>" / "alt:<id>" / "char:<id>" / "npc:<id>" / "system"） */
    senderId?: string;
    /** 若发送者是用户或其聊天小号，记录所属主用户规范实体 ID（"user:<id>"） */
    senderOwnerUserId?: string;
    /** 接收方规范实体 ID 列表 */
    recipientIds?: string[];
    /** 该消息涉及的参与方规范实体 ID 列表（默认继承自所属会话） */
    participantIds?: string[];
};

export type MeetingInviteCardConfig = {
    mode: "native" | "custom";
    /** 附加到私聊提示词中的邀请输出约定；固定控制标记仍由系统兜底。 */
    contract: string;
    /** 沙盒中运行的 HTML/CSS/JS；可用 window.STATUS_RAW / {{RAW}} 读取卡片数据。 */
    renderHtml: string;
    previewRaw: string;
};

export const DEFAULT_MEETING_INVITE_CONTRACT = [
    "当你确实希望与用户线下见面时，才输出一张邀请卡片；不要机械邀请，不要频繁邀请，每轮最多一次。",
    "卡片内容必须结合当前语境与人设填写，按下面格式逐行输出：",
    "邀请人=<你的名字>",
    "标题=<你给用户的邀请标题>",
    "说明=<本次见面的具体说明>",
    "同意反应=<用户同意后你会说的话>",
    "拒绝反应=<用户拒绝后你会说的话>",
].join("\n");

export const DEFAULT_MEETING_INVITE_PREVIEW = "邀请人=江来汛\n标题=江来汛给你递来了一张心动邀请函💌\n说明=就在楼下车里，暖气打好了，想抱抱你、亲亲你，顺便带你吃宵夜\n同意反应=算你有良心！赶紧套好外套下楼，副驾驶已经给你留好了，抱不到五分钟谁也别想走！\n拒绝反应=宝宝你耍我呢……小狗真要在车里冻死了，你真忍心看我一个人在这受冻啊？\n状态=pending";

export const DEFAULT_MEETING_INVITE_RENDER = `<style>
*{box-sizing:border-box}body{margin:0;background:transparent;color:#47382d;font:13px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}.card{padding:16px;border-radius:16px;background:linear-gradient(145deg,#fffaf2,#fff);border:1px solid rgba(160,120,76,.18);box-shadow:0 8px 24px rgba(82,58,34,.10)}.eyebrow{font-size:10px;letter-spacing:.16em;opacity:.56;margin-bottom:8px}.title{display:block;font-size:15px;line-height:1.45}.desc{margin:7px 0 14px;font-size:12px;opacity:.65}.actions{display:grid;grid-template-columns:1fr 1fr;gap:8px}.actions button{border-radius:10px;padding:9px 8px;font:inherit}.decline{border:1px solid rgba(71,56,45,.16);background:rgba(255,255,255,.72);color:inherit}.accept{border:0;background:#4b4038;color:#fff}.result{font-size:12px;opacity:.72}
</style>
<section class="card"><div class="eyebrow">OFFLINE INVITATION</div><strong id="title" class="title"></strong><p id="desc" class="desc"></p><div id="actions" class="actions"><button class="decline" data-meeting-action="decline">不同意（不要见面）</button><button class="accept" data-meeting-action="accept">同意</button></div><div id="result" class="result" hidden></div></section>
<script>
const data={};for(const line of (window.STATUS_RAW||'').split(/\\n+/)){const i=line.indexOf('=');if(i>0)data[line.slice(0,i).trim()]=line.slice(i+1).trim()}
document.getElementById('title').textContent=data['标题']||((data['邀请人']||'他')+'想邀请你见面，是否同意？');document.getElementById('desc').textContent=data['说明']||'';const status=data['状态']||'pending';if(status!=='pending'){document.getElementById('actions').hidden=true;const result=document.getElementById('result');result.hidden=false;result.textContent=status==='accepted'?(data['同意反应']||'已同意，正在进入见面剧情'):(data['拒绝反应']||'已选择不见面')}
</script>`;

export function resolveMeetingInviteCardConfig(settings?: ChatAppSettings): MeetingInviteCardConfig {
    const raw = settings?.meetingInviteCard;
    return {
        mode: raw?.mode === "custom" ? "custom" : "native",
        contract: typeof raw?.contract === "string" ? raw.contract : DEFAULT_MEETING_INVITE_CONTRACT,
        renderHtml: typeof raw?.renderHtml === "string" ? raw.renderHtml : DEFAULT_MEETING_INVITE_RENDER,
        previewRaw: typeof raw?.previewRaw === "string" ? raw.previewRaw : DEFAULT_MEETING_INVITE_PREVIEW,
    };
}

export type ChatAppSettings = {
    globalAppBackground?: string; // base64 or URL
    /** 私聊内“我的头像”默认值；单独会话头像优先 */
    globalChatUserAvatar?: string;
    /** 私聊背景默认值；单独会话背景优先 */
    globalChatBackgroundImage?: string;
    /** 聊天室 CSS 默认值；单独会话 CSS 优先，主页外观 CSS 优先级最低 */
    globalChatCustomCSS?: string;
    /** 全局私聊的邀请见面卡片输出契约与沙盒渲染。 */
    meetingInviteCard?: MeetingInviteCardConfig;
    /** 私聊默认传入的最近图片数量；单独会话设置优先 */
    globalVisionImagePromptLimit?: number;
    globalChineseThinkingPromptEnabled?: boolean;
    globalChineseThinkingPromptLength?: ChineseThinkingPromptLength;
    timeAware?: boolean; // When true, inject timestamps into prompt so AI knows message timing (default: true)
    promptViewerEnabled?: boolean; // When true, show the floating prompt viewer entry
    quickActionEnabled?: boolean; // When true, show the floating quick action entry
    browserNotificationsEnabled?: boolean; // When true, send browser Notification API alerts when page is hidden
    enterToSendEnabled?: boolean; // When true, Enter sends chat input and Shift+Enter inserts a newline
    callVibrationEnabled?: boolean; // 语音/视频来电等待接听时循环振动（默认开；iOS 网页不支持振动则无效果）
    maxToolRounds?: number; // 单条消息的工具循环轮数上限（默认 5；每轮=一次模型请求，轮内调用条数不限）
    /** 全局聊天提示音配置（新消息/发送消息/来电/致电/挂断），在“全局聊天信息”里设置 */
    globalChatSounds?: ChatSoundsConfig;
    roleplayDiscussionEnabled?: boolean;
    combinedFloatingTools?: boolean;
    floatingDockEnabled?: boolean; // 悬浮球贴边半隐藏收拢模式（默认关）
    /** 用剧情 APP 取代聊天输入栏原“线下模式”入口。 */
    storyAsOfflineMode?: boolean;
    storyAutomation?: Partial<import("./chat-automation").StoryAutomation>;
    /** 全局聊天界面风格：classic=经典普通，imessage=苹果拟态 */
    globalChatUiStyle?: "classic" | "imessage";
    /** 全局美化预设：classic=经典实色，glass=拟态半透玻璃 */
    globalBeautyPreset?: "classic" | "glass";
    /** 低内存保护模式（默认 true）：限制聊天 DOM 上限、流式节流、生成期关闭毛玻璃并错峰执行重任务，防 iOS 闪退 */
    lowMemoryProtectionEnabled?: boolean;
    /** 聊天活人感与真实手机权限（情绪余温/已读不回/短时撤回/朋友圈屏蔽/反向拉黑/直切线下）。默认 true */
    livingInteractionEnabled?: boolean;
    /** 严格 2 分钟撤回时间限制（用户撤回超过 2 分钟不可撤回）。默认 true */
    retractTwoMinuteLimitEnabled?: boolean;
};

export function isLowMemoryProtectionEnabled(settings?: ChatAppSettings): boolean {
    const s = settings ?? loadChatAppSettings();
    return s.lowMemoryProtectionEnabled !== false;
}

// ── 聊天提示音配置 ────────────────────────────────────────────────

export type ChatSoundKind = "newMessage" | "sendMessage" | "incomingCall" | "outgoingCall" | "hangup";

export type ChatSoundConfig = {
    /** 是否开启该提示音 */
    enabled?: boolean;
    /** 音频来源："file"=用户上传的音频文件（IndexedDB 资产 id）；"url"=音频 URL */
    sourceType?: "file" | "url";
    /** sourceType="file" 时为资产 id；sourceType="url" 时为音频地址 */
    value?: string;
    /** （仅新消息音效）开启后当前正打开该聊天时，角色新消息不播放音效 */
    muteActiveChat?: boolean;
    /** （仅新消息音效）开启后同一角色连续多条消息只播一次音效 */
    notifyOncePerBurst?: boolean;
};

export type ChatSoundsConfig = {
    newMessage?: ChatSoundConfig;
    sendMessage?: ChatSoundConfig;
    incomingCall?: ChatSoundConfig;
    outgoingCall?: ChatSoundConfig;
    hangup?: ChatSoundConfig;
};

/**
 * 提示音配置解析：私聊角色专属（单独会话 sounds）＞ 全局聊天信息（globalChatSounds）。
 * 会话里显式设置的字段（开关 / 音频来源 / 子开关）覆盖全局，其余字段继承全局；
 * “专属开启但没配音频”时沿用全局音频，“专属关闭”则该角色不播这个音。
 */
export function resolveChatSoundConfig(
    kind: ChatSoundKind,
    session: Pick<ChatSession, "sounds"> | null | undefined,
): ChatSoundConfig {
    const merged: ChatSoundConfig = { ...(loadChatAppSettings().globalChatSounds?.[kind] ?? {}) };
    const own = session?.sounds?.[kind];
    if (own) {
        // 只覆盖会话里显式设置的字段；undefined（如“清除音频”后的残留键）不参与覆盖
        for (const [key, value] of Object.entries(own)) {
            if (value !== undefined) (merged as Record<string, unknown>)[key] = value;
        }
    }
    return merged;
}

/** 按 id 从会话缓存取会话（提示音等同步读取路径用；找不到时返回 null）。 */
export function findChatSessionById(sessionId: string): ChatSession | null {
    return _sessionsCache.find(s => s.id === sessionId) ?? null;
}

/** 单条消息工具循环轮数上限（默认 5，夹在 1–20 之间） */
export function getMaxToolRounds(): number {
    const raw = loadChatAppSettings().maxToolRounds;
    if (typeof raw !== "number" || !Number.isFinite(raw)) return 5;
    return Math.max(1, Math.min(20, Math.round(raw)));
}

/** 视觉上下文数量：单独会话 > 全局聊天信息 > 内置默认值，私聊与群聊通用。 */
export function resolveVisionImagePromptLimit(session: Pick<ChatSession, "visionImagePromptLimit" | "visionImagePromptLimitUsesGlobal" | "isGroup"> | null | undefined): number {
    const globalValue = loadChatAppSettings().globalVisionImagePromptLimit;
    if (session?.visionImagePromptLimitUsesGlobal === false) {
        return normalizeVisionImagePromptLimit(session.visionImagePromptLimit);
    }
    return normalizeVisionImagePromptLimit(globalValue ?? session?.visionImagePromptLimit);
}

/**
 * 聊天内用户头像：当前私聊专用头像 > 全局聊天头像 > 用户资料头像。
 * 私聊专用头像不会进入群聊、朋友圈或其他 APP。
 */
export function resolveChatUserAvatar(
    session: Pick<ChatSession, "userAvatarOverride" | "isGroup"> | null | undefined,
    identityAvatar?: string | null,
): string {
    const privateChatAvatar = session?.isGroup ? "" : session?.userAvatarOverride;
    return privateChatAvatar || loadChatAppSettings().globalChatUserAvatar || identityAvatar || "";
}

/** 聊天 APP 内角色头像：专用聊天头像 > 角色卡头像；其他 APP 仍直接读取角色卡头像。 */
export function resolveChatCharacterAvatar(
    character: Pick<Character, "avatar" | "chatAvatar" | "chatAvatarEnabled"> | null | undefined,
): string {
    if (character?.chatAvatarEnabled && character.chatAvatar) return character.chatAvatar;
    return character?.avatar || "";
}

/** 聊天背景：单独会话 > 全局聊天信息，私聊与群聊通用。 */
export function resolveChatBackgroundImage(session: Pick<ChatSession, "backgroundImage" | "isGroup"> | null | undefined): string {
    if (session?.backgroundImage) return session.backgroundImage;
    return loadChatAppSettings().globalChatBackgroundImage || "";
}

/** 会话是否开启线上流式生成（默认关；按会话独立控制，单聊/群聊都生效） */
export function isSessionStreamingEnabled(session: Pick<ChatSession, "streamOnline" | "streamOffline"> | null | undefined, online: boolean): boolean {
    if (!session) return false;
    return online ? session.streamOnline === true : session.streamOffline === true;
}

export const CHAT_APP_SETTINGS_UPDATED_EVENT = "chat-app-settings-updated";
export const CHAT_MESSAGE_PUSHED_EVENT = "chat-message-pushed";
export const CHAT_MESSAGES_DELETED_EVENT = "chat-messages-deleted";
export const CHAT_REQUEST_REPLY_EVENT = "chat-request-reply";
/** 长按编辑整批回复后重建消息：携带新消息与编辑后的原文，供云同步回写。 */
export const CHAT_RESPONSE_BATCH_REPLACED_EVENT = "chat-response-batch-replaced";

let _activeChatSessionId: string | null = null;

/** 告诉共享消息层当前真正显示在前台的聊天室，供未读计数统一判断。 */
export function setActiveChatSessionId(sessionId: string | null): void {
    _activeChatSessionId = sessionId;
}

/** 当前显示在前台的聊天室 id（没有打开任何聊天室时为 null）。 */
export function getActiveChatSessionId(): string | null {
    return _activeChatSessionId;
}

export function markChatSessionRead(sessionId: string): void {
    const session = _sessionsCache.find(item => item.id === sessionId);
    if (!session || session.unreadCount === 0) return;
    session.unreadCount = 0;
    dbPutSessions([session]);
    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId } }));
    }
}

const AVATAR_ACCEPT_RE = /[\[【]\s*接受头像推荐\s*[\]】]/;
const AVATAR_DECLINE_RE = /[\[【]\s*拒绝头像推荐\s*[\]】]/;

function resolvePendingAvatarRecommendation(message: ChatMessage): void {
    if (message.role !== "assistant" || !message.rawResponseText) return;

    const session = _sessionsCache.find(item => item.id === message.sessionId);
    if (!session || session.isGroup) return;
    // 倒序索引遍历，避免 [..._messagesCache].reverse() 拷贝全量消息数组触发内存峰值
    let legacyRecommendation: ChatMessage | undefined;
    for (let i = _messagesCache.length - 1; i >= 0; i -= 1) {
        const item = _messagesCache[i];
        if (
            item.sessionId === message.sessionId
            && item.role === "user"
            && item.mediaType === "image"
            && item.mediaData?.avatarRecommendationForCharacterId === session.contactId
            && item.mediaData?.avatarRecommendationStatus === "pending"
            && Boolean(item.mediaUrl)
        ) {
            legacyRecommendation = item;
            break;
        }
    }
    const recommendation = legacyRecommendation
        || findUserAvatarChangeIntent(_messagesCache, message.sessionId, session.contactId)?.image;
    if (!recommendation) return;

    const explicitAccepted = AVATAR_ACCEPT_RE.test(message.rawResponseText);
    const explicitDeclined = AVATAR_DECLINE_RE.test(message.rawResponseText);
    const inferredDecision = !explicitAccepted && !explicitDeclined
        ? inferAvatarDecisionFromReply(`${message.rawResponseText}\n${message.content}`)
        : null;
    const accepted = explicitAccepted || inferredDecision === "accepted";
    const declined = explicitDeclined || inferredDecision === "declined";
    if (!accepted && !declined) return;

    recommendation.mediaData = {
        ...recommendation.mediaData,
        avatarRecommendationForCharacterId: session.contactId,
        avatarRecommendationStatus: accepted ? "accepted" : "declined",
    };
    dbPutMessage(recommendation);

    if (accepted && recommendation.mediaUrl) {
        const characters = loadCharacters();
        const index = characters.findIndex(character => character.id === session.contactId);
        if (index >= 0) {
            characters[index] = {
                ...characters[index],
                avatar: recommendation.mediaUrl,
                updatedAt: new Date().toISOString(),
            };
            saveCharacters(characters);
        }
    }

    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("chat-avatar-recommendation-resolved", {
            detail: { sessionId: message.sessionId, accepted },
        }));
    }
}

// ── Media Preview Map ─────────────────────────
const MEDIA_PREVIEW_MAP: Record<string, string> = {
    image: "[图片]", audio: "[语音]", video: "[视频]",
    red_packet: "[红包]", transfer: "[转账]", location: "[位置]",
    poke: "[拍了拍你]", sticker: "[表情]", quote: "[引用]", dice: "[掷骰子]",
    gift: "[礼物]",
    contact_card: "[名片]",
    payment_request: "[代付请求]",
    iou: "[借条]",
    music: "[音乐]",
    music_share: "[音乐分享]",
    listening_invite: "[一起听邀请]",
    xiaohongshu_note_share: "[小红书分享]",
    moment_share: "[朋友圈分享]",
    shop_product_share: "[商品]",
    app_card: "[应用卡片]",
    tool_notice: "[执行动作]",
    system_instruction: "[系统指令]",
    group_chain: "[群接龙]",
    group_poll: "[群投票]",
    media_file: "[文件]",
};

export function isReadingDiscussMessage(msg: Pick<ChatMessage, "origin" | "mediaType">): boolean {
    return msg.origin === "reading_discuss" || msg.mediaType === "reading_discuss";
}

export function isSystemInstructionMessage(msg: Pick<ChatMessage, "role" | "mediaType">): boolean {
    return msg.role === "system" && msg.mediaType === "system_instruction";
}

const HIDDEN_SYSTEM_INSTRUCTION_RE = /<hidden-system>([\s\S]*?)<\/hidden-system>/gi;

/** 系统事件在聊天界面中可见的小横条文案；隐藏标签中的提示词绝不渲染。 */
export function getSystemInstructionDisplayContent(content: string): string {
    return content.replace(HIDDEN_SYSTEM_INSTRUCTION_RE, "").replace(/\n{2,}/g, "\n").trim();
}

/** 取出供角色与短期记忆读取的详细内容；有隐藏标签时不重复带上外层展示文案。 */
export function getSystemInstructionPromptContent(content: string): string {
    const hidden: string[] = [];
    content.replace(HIDDEN_SYSTEM_INSTRUCTION_RE, (_full, body: string) => {
        const normalized = body.trim();
        if (normalized) hidden.push(normalized);
        return "";
    });
    return hidden.length > 0 ? hidden.join("\n") : content.trim();
}

export function getChatMessagePreview(msg: ChatMessage): string {
    if (isReadingDiscussMessage(msg)) return "";

    const userName = (() => { try { return resolveUserIdentity()?.name; } catch { return undefined; } })();
    const toYou = (text: string) => userName ? text.replace(new RegExp(userName, "g"), "你") : text;

    // Retracted: "你/对方撤回了一条消息"
    if (msg.isRetracted) return (msg.role === "user" ? "你" : "对方") + "撤回了一条消息";

    if (msg.mediaType === "tool_result" || msg.mediaType === "tool_call") return "";
    if (msg.mediaType === "quote" && msg.content) return msg.content;
    if (msg.mediaType === "music_notify") return msg.content;
    if (msg.mediaType === "memory_write_request") {
        const status = msg.mediaData?.memoryRequestStatus;
        if (status === "approved") return "[已写入长期记忆]";
        if (status === "ignored") return "[已忽略记忆写入]";
        return "[记忆写入申请]";
    }
    if (isSystemInstructionMessage(msg)) {
        const content = getSystemInstructionDisplayContent(msg.content);
        if (msg.mediaData?.compactSystemInstruction) return content;
        return content ? `[系统指令] ${content}` : "[系统指令]";
    }

    // Action notifications: show natural language with user name → "你"
    if (msg.mediaType === "accept_red_packet" || msg.mediaType === "decline_red_packet"
        || msg.mediaType === "accept_transfer" || msg.mediaType === "decline_transfer"
        || msg.mediaType === "accept_payment_request" || msg.mediaType === "decline_payment_request"
        || msg.mediaType === "accept_iou" || msg.mediaType === "decline_iou" || msg.mediaType === "forgive_iou"
        || msg.mediaType === "group_admin_notice") {
        return toYou(msg.content);
    }

    // Call messages: stored as assistant/user role, detect by content
    const callInit = msg.content?.match(/\[我向(.+?)发起了((?:语音|视频)通话)\]/);
    if (callInit) {
        if (msg.role === "user") return `你向${callInit[1]}发起了${callInit[2]}`;
        const sess = _sessionsCache.find(s => s.id === msg.sessionId);
        const charName = msg.senderName || (!sess?.isGroup
            ? loadCharacters().find(c => c.id === sess?.contactId)?.name
            : undefined);
        if (sess?.isGroup || callInit[1] === "群聊") {
            return `${charName || "对方"}向群聊发起了${callInit[2]}`;
        }
        return `${charName || "对方"}向你发起了${callInit[2]}`;
    }
    const callHangup = msg.content?.match(/\[我挂断了((?:群?(?:语音|视频))通话)\]/);
    if (callHangup) {
        const dur = msg.mediaData?.callDuration;
        return dur ? `${callHangup[1]} ${dur}` : callHangup[1];
    }
    const callReject = msg.content?.match(/\[我拒绝了((?:群?(?:语音|视频))通话)\]/);
    if (callReject) return `你拒绝了${callReject[1]}`;
    const callCancel = msg.content?.match(/\[我取消了((?:群?(?:语音|视频))通话)\]/);
    if (callCancel) return `你取消了${callCancel[1]}`;

    // Poke: "你 拍了拍 XX" / "XX 拍了拍 你" (no brackets, user name → "你")
    if (msg.mediaType === "poke") {
        const sender = msg.mediaData?.pokeSender || (msg.role === "user" ? "你" : "对方");
        const target = msg.mediaData?.pokeTarget || (msg.role === "user" ? "对方" : "你");
        const dSender = (userName && sender === userName) ? "你" : sender;
        const dTarget = (userName && target === userName) ? "你" : target;
        return `${dSender} 拍了拍 ${dTarget}`;
    }
    if (msg.mediaType === "media_file" && msg.mediaData?.fileType === "image") {
        return msg.mediaData.label ? `[图片] ${msg.mediaData.label}` : "[图片]";
    }
    if (msg.mediaType === "image") {
        const label = msg.mediaData?.label?.trim();
        return label ? `[图片] ${label}` : "[图片]";
    }
    if (msg.mediaType === "app_card") {
        const appName = msg.mediaData?.appName || "APP";
        const title = msg.mediaData?.appCardTitle || msg.mediaData?.appCardSummary || msg.content;
        return title ? `[${appName}] ${title}` : `[${appName}]`;
    }
    if (msg.mediaType === "shop_product_share") {
        const snap = msg.mediaData?.shopProductShare;
        if (snap) {
            const price = Number.isFinite(snap.price) ? ` ¥${snap.price}` : "";
            return `[商品] ${snap.name}${price}`;
        }
        return "[商品]";
    }
    if (msg.mediaType === "novel_share") {
        const snap = msg.mediaData?.novelShare;
        if (snap) {
            const chSuffix = typeof snap.chapterIndex === "number" ? ` · 第${snap.chapterIndex + 1}章` : "";
            return `[同人分享] 《${snap.title}》${chSuffix}`;
        }
        return "[同人分享]";
    }
    if (msg.mediaType === "group_chain") {
        const title = msg.mediaData?.groupChain?.title || msg.mediaData?.label;
        return title ? `[群接龙] ${title}` : "[群接龙]";
    }
    if (msg.mediaType === "group_poll") {
        const title = msg.mediaData?.groupPoll?.title || msg.mediaData?.label;
        return title ? `[群投票] ${title}` : "[群投票]";
    }

    if (msg.mediaType) return MEDIA_PREVIEW_MAP[msg.mediaType] || `[${msg.mediaType}]`;

    // Silent thought/status: empty content + folded panel → "♥"
    if (!msg.content.trim() && (msg.innerMonologue || msg.statusPanel || msg.reasoningText) && msg.role === "assistant") return "♥";

    // System messages: call messages → clean format, others → user name → "你"
    if (msg.role === "system") {
        const c = msg.content;
        // Call initiation: [我向XX发起了语音通话] → 你/对方发起了语音通话
        const initiate = c.match(/\[我向(.+?)发起了((?:语音|视频)通话)\]/);
        if (initiate) {
            const target = initiate[1];
            if (userName && target === userName) return `对方发起了${initiate[2]}`;
            return `你发起了${initiate[2]}`;
        }
        // Follow-up AI initiated: [我发起了语音通话] → 对方发起了语音通话
        const initNoTarget = c.match(/\[我发起了((?:语音|视频)通话)\]/);
        if (initNoTarget) return `对方发起了${initNoTarget[1]}`;
        // Hangup: [我挂断了语音通话] → 语音通话 05:23 (duration from mediaData or legacy content)
        const hangup = c.match(/\[我挂断了(群?(?:语音|视频)通话)\](?:\(时长\s*(\d+:\d+)\))?/);
        if (hangup) {
            const dur = msg.mediaData?.callDuration || hangup[2];
            return dur ? `${hangup[1]} ${dur}` : hangup[1];
        }
        // Reject: [我拒绝了语音通话] → 你拒绝了语音通话
        const reject = c.match(/\[我拒绝了(群?(?:语音|视频)通话)\]/);
        if (reject) return `你拒绝了${reject[1]}`;
        // Cancel: [我取消了语音通话] → 你取消了语音通话
        const cancel = c.match(/\[我取消了(群?(?:语音|视频)通话)\]/);
        if (cancel) return `你取消了${cancel[1]}`;
        // Other system messages: user name → "你"
        return toYou(c);
    }

    return msg.content;
}

function hasPreviewText(text: string | undefined): boolean {
    return !!text?.trim();
}

function isSessionPreviewCandidate(msg: ChatMessage): boolean {
    if (isReadingDiscussMessage(msg)) return false;
    if (msg.mediaType === "tool_result" || msg.mediaType === "tool_call") return false;
    if (msg.mediaType === "tool_notice") return false;
    if (msg.mediaType === "memory_write_request") return false;
    if (msg.role === "tool") return false;
    if (msg.nativeToolCalls?.length && !hasPreviewText(msg.content)) return false;
    if (msg.mediaData?.readOnlySilentStatus) return false;

    if (msg.isRetracted) return true;
    if (msg.mediaType) return true;
    if (hasPreviewText(msg.content)) return true;
    if (hasPreviewText(msg.statusPanel) || hasPreviewText(msg.innerMonologue) || hasPreviewText(msg.reasoningText)) return true;

    return false;
}

function getStableMessageOrder(msg: ChatMessage): number | null {
    return typeof msg.order === "number" && Number.isFinite(msg.order) ? msg.order : null;
}

function getMessageTimeValue(msg: Pick<ChatMessage, "createdAt">): number {
    const value = new Date(msg.createdAt).getTime();
    return Number.isFinite(value) ? value : 0;
}

export function compareChatMessages(a: ChatMessage, b: ChatMessage): number {
    const aOrder = getStableMessageOrder(a);
    const bOrder = getStableMessageOrder(b);
    if (aOrder !== null && bOrder !== null && aOrder !== bOrder) {
        return aOrder - bOrder;
    }

    const timeDiff = getMessageTimeValue(a) - getMessageTimeValue(b);
    if (timeDiff !== 0) return timeDiff;

    if (aOrder !== null && bOrder === null) return -1;
    if (aOrder === null && bOrder !== null) return 1;
    return a.id.localeCompare(b.id);
}

let indexedMessages: ChatMessage[] | undefined;
let indexedMessageCount = -1;
const messagePositionsBySession = new Map<string, number[]>();

function getSortedSessionMessages(sessionId: string): ChatMessage[] {
    const messages = _loadAllMessages();
    // 缓存位置而非消息对象：编辑/撤回替换原对象时仍会读到最新内容。
    if (indexedMessages !== messages || indexedMessageCount !== messages.length) {
        messagePositionsBySession.clear();
        messages.forEach((message, index) => {
            const positions = messagePositionsBySession.get(message.sessionId) || [];
            positions.push(index);
            messagePositionsBySession.set(message.sessionId, positions);
        });
        indexedMessages = messages;
        indexedMessageCount = messages.length;
    }
    return (messagePositionsBySession.get(sessionId) || []).map(index => messages[index]).sort(compareChatMessages);
}

function getNextMessageOrder(sessionId: string): number {
    const cached = _nextMessageOrderCache.get(sessionId);
    if (cached !== undefined) {
        _nextMessageOrderCache.set(sessionId, cached + 1);
        return cached;
    }
    let maxOrder = -1;
    for (const msg of _messagesCache) {
        if (msg.sessionId !== sessionId) continue;
        const order = getStableMessageOrder(msg);
        if (order !== null && order > maxOrder) maxOrder = order;
    }
    const next = maxOrder + 1;
    _nextMessageOrderCache.set(sessionId, next + 1);
    return next;
}

function rememberMessageOrder(message: ChatMessage): void {
    const order = getStableMessageOrder(message);
    if (order === null) return;
    const next = order + 1;
    if ((_nextMessageOrderCache.get(message.sessionId) ?? 0) < next) {
        _nextMessageOrderCache.set(message.sessionId, next);
    }
}

function reindexSessionMessageOrders(sessionId: string): void {
    const ordered = getSortedSessionMessages(sessionId);
    const changed = new Map<string, ChatMessage>();

    ordered.forEach((msg, index) => {
        if (msg.order === index) return;
        changed.set(msg.id, { ...msg, order: index });
    });

    _nextMessageOrderCache.set(sessionId, ordered.length);
    if (changed.size === 0) return;
    _messagesCache = _messagesCache.map(msg => changed.get(msg.id) || msg);
    dbPutMessages([...changed.values()]);
}

export function reindexSessionMessageOrdersByTime(sessionId: string): void {
    const ordered = _loadAllMessages()
        .filter(m => m.sessionId === sessionId)
        .sort((a, b) => {
            const timeDiff = getMessageTimeValue(a) - getMessageTimeValue(b);
            if (timeDiff !== 0) return timeDiff;
            return a.id.localeCompare(b.id);
        });
    const changed = new Map<string, ChatMessage>();

    ordered.forEach((msg, index) => {
        if (msg.order === index) return;
        changed.set(msg.id, { ...msg, order: index });
    });
    _nextMessageOrderCache.set(sessionId, ordered.length);

    if (changed.size > 0) {
        _messagesCache = _messagesCache.map(msg => changed.get(msg.id) || msg);
        dbPutMessages([...changed.values()]);
    }

    const lastMsg = getLastVisibleSessionMessage(sessionId);
    const sessions = loadChatSessions();
    const sessIdx = sessions.findIndex(s => s.id === sessionId);
    if (sessIdx !== -1 && lastMsg) {
        sessions[sessIdx].lastMessageId = lastMsg.id;
        sessions[sessIdx].lastMessagePreview = getChatMessagePreview(lastMsg);
        sessions[sessIdx].updatedAt = lastMsg.createdAt;
        saveChatSessions(sessions);
    }
}

export function getLastVisibleSessionMessage(sessionId: string): ChatMessage | null {
    // 热路径只需要“最后一条”，不应先 filter + sort 分配整份会话消息。
    // 单次线性扫描也能兼容旧数据缺失 order、同时间戳等排序规则。
    let last: ChatMessage | null = null;
    for (const msg of _messagesCache) {
        if (msg.sessionId !== sessionId || !isSessionPreviewCandidate(msg)) continue;
        if (!last || compareChatMessages(last, msg) < 0) last = msg;
    }
    return last;
}

export function getLastSessionMessage(sessionId: string): ChatMessage | null {
    let last: ChatMessage | null = null;
    for (const msg of _messagesCache) {
        if (msg.sessionId !== sessionId) continue;
        if (!last || compareChatMessages(last, msg) < 0) last = msg;
    }
    return last;
}

// ── Storage Keys (settings & follow-up stay in localStorage) ──
const SETTINGS_KEY = "ai_phone_chat_settings_v1";
const DEFAULT_CHAT_APP_SETTINGS: ChatAppSettings = {
    timeAware: true,
    promptViewerEnabled: false,
    quickActionEnabled: false,
    enterToSendEnabled: false,
    floatingDockEnabled: false,
    storyAsOfflineMode: false,
};

// ── In-Memory Caches (hydrated from IndexedDB on startup) ──────────
let _contactsCache: ChatContact[] = [];
let _sessionsCache: ChatSession[] = [];
let _messagesCache: ChatMessage[] = [];
export function refreshChatImageRecord(row: ChatMessage) {
    _messagesCache = _messagesCache.map(message => message.id === row.id ? { ...message, mediaUrl:row.mediaUrl,
        mediaData:{...message.mediaData,...row.mediaData} } : message);
    if(typeof window!=="undefined")window.dispatchEvent(new CustomEvent("chat-messages-updated",{detail:{sessionId:row.sessionId}}));
}
let _nextMessageOrderCache = new Map<string, number>();
let _hydrated = false;
let _hydratePromise: Promise<void> | null = null;

type NormalizedList<T> = { items: T[]; changed: boolean };
type NormalizedSessionList = NormalizedList<ChatSession> & { redirects: Map<string, string> };

function parseIsoTime(value: string | undefined): number {
    if (!value) return 0;
    const parsed = new Date(value).getTime();
    return Number.isFinite(parsed) ? parsed : 0;
}

function isPreferredContact(candidate: ChatContact, current: ChatContact): boolean {
    const candidateTime = parseIsoTime(candidate.addedAt);
    const currentTime = parseIsoTime(current.addedAt);
    if (candidateTime !== currentTime) return candidateTime > currentTime;
    return candidate.id.localeCompare(current.id) > 0;
}

function normalizeChatContacts(contacts: ChatContact[]): NormalizedList<ChatContact> {
    const normalized: ChatContact[] = [];
    const indexByScopedCharacter = new Map<string, number>();
    let changed = false;

    for (const contact of contacts) {
        const characterId = contact.characterId?.trim();
        if (!contact.id || !characterId) {
            changed = true;
            continue;
        }
        const normalizedOwner = contact.ownerUserId?.trim()
            ? (contact.ownerUserId.trim().startsWith("user:")
                ? contact.ownerUserId.trim()
                : makeUserEntityId(contact.ownerUserId.trim()))
            : undefined;
        const item = characterId === contact.characterId && normalizedOwner === contact.ownerUserId
            ? contact
            : {
                ...contact,
                characterId,
                ...(normalizedOwner ? { ownerUserId: normalizedOwner } : {}),
            };
        const scopedKey = `${normalizedOwner || "__legacy__"}::${characterId}`;
        const existingIndex = indexByScopedCharacter.get(scopedKey);
        if (existingIndex === undefined) {
            indexByScopedCharacter.set(scopedKey, normalized.length);
            normalized.push(item);
            if (item !== contact) changed = true;
            continue;
        }

        changed = true;
        if (isPreferredContact(item, normalized[existingIndex])) {
            normalized[existingIndex] = item;
        }
    }

    return { items: normalized, changed };
}

function getSessionActivityTime(session: ChatSession): number {
    const lastVisible = getLastVisibleSessionMessage(session.id);
    return Math.max(parseIsoTime(lastVisible?.createdAt), parseIsoTime(session.updatedAt));
}

function isPreferredSession(candidate: ChatSession, current: ChatSession): boolean {
    const candidateActivity = getSessionActivityTime(candidate);
    const currentActivity = getSessionActivityTime(current);
    if (candidateActivity !== currentActivity) return candidateActivity > currentActivity;

    const candidateUpdated = parseIsoTime(candidate.updatedAt);
    const currentUpdated = parseIsoTime(current.updatedAt);
    if (candidateUpdated !== currentUpdated) return candidateUpdated > currentUpdated;

    return candidate.id.localeCompare(current.id) > 0;
}

function normalizeChatSessions(sessions: ChatSession[]): NormalizedSessionList {
    const byId = new Map<string, ChatSession>();
    const idOrder: string[] = [];
    const redirects = new Map<string, string>();
    let changed = false;

    for (const session of sessions) {
        const id = session.id?.trim();
        const contactId = session.contactId?.trim();
        if (!id || !contactId) {
            changed = true;
            continue;
        }
        const item = id === session.id && contactId === session.contactId
            ? session
            : { ...session, id, contactId };
        const existing = byId.get(id);
        if (!existing) {
            byId.set(id, item);
            idOrder.push(id);
            if (item !== session) changed = true;
            continue;
        }

        changed = true;
        if (isPreferredSession(item, existing)) {
            byId.set(id, item);
        }
    }

    const normalized: ChatSession[] = [];
    const privateIndexByContact = new Map<string, number>();

    for (const id of idOrder) {
        const session = byId.get(id);
        if (!session) continue;
        if (session.isGroup) {
            normalized.push(session);
            continue;
        }

        let scopedContactKey: string;
        if (session.chatAccountId) {
            scopedContactKey = `${session.chatAccountId}::${session.contactId}`;
        } else if (session.peerKind === "user" || session.contactId.startsWith("user:")) {
            const own = resolveSessionOwnership(session);
            const pairKey = [...own.participantIds].sort().join(",") || session.contactId;
            scopedContactKey = `user_dm::${pairKey}`;
        } else {
            const own = resolveSessionOwnership(session);
            const ownerKey = [...own.ownerUserIds].sort().join(",") || "__default__";
            scopedContactKey = `main::${session.contactId}::${ownerKey}`;
        }
        const existingIndex = privateIndexByContact.get(scopedContactKey);
        if (existingIndex === undefined) {
            privateIndexByContact.set(scopedContactKey, normalized.length);
            normalized.push(session);
            continue;
        }

        changed = true;
        if (isPreferredSession(session, normalized[existingIndex])) {
            const previous = normalized[existingIndex];
            if (previous.id !== session.id) redirects.set(previous.id, session.id);
            normalized[existingIndex] = session;
        } else if (session.id !== normalized[existingIndex].id) {
            redirects.set(session.id, normalized[existingIndex].id);
        }
    }

    return { items: normalized, changed, redirects };
}

// ── 用户主动删除的好友（墓碑）────────────────────────
// 删好友是「删联系人、留会话」——会话留着，重新加回来才能接上历史记录。
// 但下面的 restoreContactsForPrivateSessions 是条数据抢救逻辑：它看到
// 「有会话却没联系人」就认定联系人表丢了，照着会话把联系人重建回来，
// 于是刚删掉的好友立刻复活。这里把用户的主动删除记一笔，让抢救逻辑跳过
// 它们；重新加好友时 addChatContact 会自动销掉墓碑。
const REMOVED_CONTACTS_KEY = "ai_phone_removed_contacts_v1";
registerKvMigration(REMOVED_CONTACTS_KEY);

function loadRemovedContactIds(): Set<string> {
    if (typeof window === "undefined") return new Set<string>();
    try {
        const raw = kvGet(REMOVED_CONTACTS_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        const ids: string[] = Array.isArray(parsed) ? parsed.filter((id: unknown): id is string => typeof id === "string" && !!id) : [];
        return new Set<string>(ids);
    } catch {
        return new Set<string>();
    }
}

function saveRemovedContactIds(ids: Set<string>): void {
    if (typeof window === "undefined") return;
    kvSet(REMOVED_CONTACTS_KEY, JSON.stringify([...ids]));
}

function markContactRemoved(characterId: string): void {
    if (!characterId) return;
    const ids = loadRemovedContactIds();
    if (ids.has(characterId)) return;
    ids.add(characterId);
    saveRemovedContactIds(ids);
}

function unmarkContactRemoved(characterId: string): void {
    if (!characterId) return;
    const ids = loadRemovedContactIds();
    if (!ids.delete(characterId)) return;
    saveRemovedContactIds(ids);
}

function restoreContactsForPrivateSessions(contacts: ChatContact[], sessions: ChatSession[]): NormalizedList<ChatContact> {
    const characterIds = new Set(loadCharacters().map(character => character.id));
    const removedByUser = loadRemovedContactIds();
    const privateSessionsWithMessages = sessions.filter(session =>
        !session.isGroup
        && !session.chatAccountId
        && session.contactId
        && characterIds.has(session.contactId)
        && !removedByUser.has(session.contactId)
        && Boolean(getLastVisibleSessionMessage(session.id))
    );
    if (privateSessionsWithMessages.length === 0 || contacts.length >= privateSessionsWithMessages.length) {
        return { items: contacts, changed: false };
    }
    if (contacts.length > 0 && contacts.length > Math.floor(privateSessionsWithMessages.length / 2)) {
        return { items: contacts, changed: false };
    }

    const contactIds = new Set(contacts.map(contact => contact.characterId));
    const restored: ChatContact[] = [...contacts];
    let changed = false;

    for (const session of privateSessionsWithMessages) {
        if (contactIds.has(session.contactId)) continue;
        const safeId = session.contactId.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 80) || Date.now().toString(36);
        restored.push({
            id: `contact_recovered_${safeId}`,
            characterId: session.contactId,
            addedAt: session.updatedAt || new Date().toISOString(),
        });
        contactIds.add(session.contactId);
        changed = true;
    }

    const normalized = normalizeChatContacts(restored);
    return { items: normalized.items, changed: changed || normalized.changed };
}

function redirectMessagesToPreferredSessions(redirects: Map<string, string>): number {
    if (redirects.size === 0) return 0;
    const affectedSessionIds = new Set<string>();
    const changedMessages: ChatMessage[] = [];

    _messagesCache = _messagesCache.map(message => {
        const nextSessionId = redirects.get(message.sessionId);
        if (!nextSessionId || nextSessionId === message.sessionId) return message;
        affectedSessionIds.add(nextSessionId);
        const updated = { ...message, sessionId: nextSessionId };
        changedMessages.push(updated);
        return updated;
    });

    if (changedMessages.length === 0) return 0;
    dbPutMessages(changedMessages);
    affectedSessionIds.forEach(reindexSessionMessageOrders);
    return changedMessages.length;
}

function normalizeLegacyTextToolHistory(messages: ChatMessage[]): {
    items: ChatMessage[];
    changedMessages: ChatMessage[];
} {
    const byId = new Map(messages.map(message => [message.id, message]));
    const changed = new Map<string, ChatMessage>();
    const added: ChatMessage[] = [];
    const sorted = [...messages].sort(compareChatMessages);

    for (const original of sorted) {
        const current = byId.get(original.id) || original;

        if (current.role === "user" && current.mediaType === "tool_result" && !current.nativeToolResult) {
            const normalized = { ...current, role: "tool" as const };
            byId.set(current.id, normalized);
            changed.set(current.id, normalized);
            continue;
        }

        if (current.role !== "assistant" || current.mediaType !== "tool_result" || current.nativeToolResult) continue;
        const directiveText = extractTextToolDirectiveText(current.content);
        if (!directiveText) continue;

        const currentTime = parseIsoTime(current.createdAt);
        const candidateCopies = sorted
            .map(message => byId.get(message.id) || message)
            .filter(message => {
                if (
                    message.sessionId !== current.sessionId
                    || message.role !== "assistant"
                    || message.mediaType !== "tool_notice"
                    || !message.rawResponseText
                ) return false;
                if (message.rawResponseText === current.content) return true;
                const copyTime = parseIsoTime(message.createdAt);
                return Math.abs(copyTime - currentTime) < 60_000
                    && extractTextToolDirectiveText(message.rawResponseText) === directiveText;
            });
        const copyGroups = new Map<string, ChatMessage[]>();
        for (const copy of candidateCopies) {
            if (!copy.responseBatchId) continue;
            const group = copyGroups.get(copy.responseBatchId) || [];
            group.push(copy);
            copyGroups.set(copy.responseBatchId, group);
        }
        const currentOrder = getStableMessageOrder(current);
        const matchingCopies = [...copyGroups.values()].sort((left, right) => {
            const score = (group: ChatMessage[]) => Math.min(...group.map(copy => {
                const copyOrder = getStableMessageOrder(copy);
                if (currentOrder !== null && copyOrder !== null) {
                    return copyOrder >= currentOrder
                        ? copyOrder - currentOrder
                        : 1_000_000 + currentOrder - copyOrder;
                }
                return Math.abs(parseIsoTime(copy.createdAt) - currentTime);
            }));
            return score(left) - score(right);
        })[0] || [];

        const responseBatchId = matchingCopies[0]?.responseBatchId || current.responseBatchId || createResponseBatchId();
        const copyOrders = matchingCopies
            .map(message => getStableMessageOrder(message))
            .filter((order): order is number => order !== null);
        const nextOrder = copyOrders.length > 0
            ? Math.max(...copyOrders) + 0.0001
            : current.order;
        const normalizedCall: ChatMessage = {
            ...current,
            content: directiveText,
            mediaType: "tool_call",
            responseBatchId,
            rawResponseText: undefined,
            order: nextOrder,
        };
        byId.set(current.id, normalizedCall);
        changed.set(current.id, normalizedCall);

        for (const copy of matchingCopies) {
            const normalizedCopy: ChatMessage = {
                ...copy,
                mediaType: undefined,
                responseBatchId,
            };
            byId.set(copy.id, normalizedCopy);
            changed.set(copy.id, normalizedCopy);
        }
    }

    for (const original of sorted) {
        const current = byId.get(original.id) || original;
        if (
            current.role !== "assistant"
            || current.mediaType !== "tool_notice"
            || !current.rawResponseText
            || !current.responseBatchId
        ) continue;
        const directiveText = extractTextToolDirectiveText(current.rawResponseText);
        if (!directiveText) continue;

        const batchCopies = sorted
            .map(message => byId.get(message.id) || message)
            .filter(message =>
                message.sessionId === current.sessionId
                && message.responseBatchId === current.responseBatchId
                && message.role === "assistant"
                && message.mediaType === "tool_notice"
            );
        for (const copy of batchCopies) {
            const normalizedCopy: ChatMessage = { ...copy, mediaType: undefined };
            byId.set(copy.id, normalizedCopy);
            changed.set(copy.id, normalizedCopy);
        }

        const copyOrders = batchCopies
            .map(message => getStableMessageOrder(message))
            .filter((order): order is number => order !== null);
        const toolCall: ChatMessage = {
            id: createMessageId(),
            sessionId: current.sessionId,
            role: "assistant",
            content: directiveText,
            status: current.status,
            createdAt: current.createdAt,
            order: copyOrders.length > 0 ? Math.max(...copyOrders) + 0.0001 : current.order,
            responseBatchId: current.responseBatchId,
            responseRoundId: current.responseRoundId,
            editableResponseText: current.editableResponseText,
            mediaType: "tool_call",
            senderCharacterId: current.senderCharacterId,
            senderName: current.senderName,
        };
        added.push(toolCall);
        byId.set(toolCall.id, toolCall);
        changed.set(toolCall.id, toolCall);
    }

    return {
        items: [...messages.map(message => byId.get(message.id) || message), ...added],
        changedMessages: [...changed.values()],
    };
}

/**
 * 启动时自动瘦身：
 * 1. 同一 responseBatchId 的多条气泡只保留第一条的 rawResponseText，剔除后续气泡的重复拷贝；
 * 2. 同一 responseRoundId 的多条群聊气泡只保留第一条的 editableResponseText；
 * 3. 每个会话超过最近 30 条之前的历史消息，剥离庞大的原生工具重放推理快照
 *    （nativeToolReasoning / nativeToolOpenRouterReasoningDetails）。
 */
const NATIVE_TOOL_SNAPSHOT_KEEP_RECENT = 30;

function deduplicateBatchMetadataAndCompactHistory(messages: ChatMessage[]): {
    items: ChatMessage[];
    changedMessages: ChatMessage[];
} {
    const byId = new Map(messages.map(m => [m.id, m]));
    const changed = new Map<string, ChatMessage>();
    const sorted = [...messages].sort(compareChatMessages);

    const seenBatchRaw = new Set<string>();
    const seenRoundEditable = new Set<string>();

    for (const original of sorted) {
        let current = byId.get(original.id) || original;
        let modified = false;

        if (current.responseBatchId && current.rawResponseText !== undefined) {
            const batchKey = `${current.sessionId}\u0000${current.responseBatchId}`;
            if (seenBatchRaw.has(batchKey)) {
                current = { ...current, rawResponseText: undefined };
                modified = true;
            } else {
                seenBatchRaw.add(batchKey);
            }
        }

        if (current.responseRoundId && current.editableResponseText !== undefined) {
            const roundKey = `${current.sessionId}\u0000${current.responseRoundId}`;
            if (seenRoundEditable.has(roundKey)) {
                current = { ...current, editableResponseText: undefined };
                modified = true;
            } else {
                seenRoundEditable.add(roundKey);
            }
        }

        if (modified) {
            byId.set(current.id, current);
            changed.set(current.id, current);
        }
    }

    // 按会话统计倒数位置，清理超过最近 NATIVE_TOOL_SNAPSHOT_KEEP_RECENT 条的庞大推理重放快照
    const sessionCounts = new Map<string, number>();
    for (let i = sorted.length - 1; i >= 0; i -= 1) {
        const original = sorted[i];
        const count = (sessionCounts.get(original.sessionId) || 0) + 1;
        sessionCounts.set(original.sessionId, count);
        if (count <= NATIVE_TOOL_SNAPSHOT_KEEP_RECENT) continue;

        const current = byId.get(original.id) || original;
        if (
            current.nativeToolReasoning !== undefined
            || current.nativeToolOpenRouterReasoningDetails !== undefined
        ) {
            const cleaned: ChatMessage = {
                ...current,
                nativeToolReasoning: undefined,
                nativeToolOpenRouterReasoningDetails: undefined,
            };
            byId.set(cleaned.id, cleaned);
            changed.set(cleaned.id, cleaned);
        }
    }

    return {
        items: messages.map(m => byId.get(m.id) || m),
        changedMessages: [...changed.values()],
    };
}

function refreshSessionPreviewMetadata(sessions: ChatSession[]): NormalizedList<ChatSession> {
    let changed = false;
    const items = sessions.map(session => {
        const lastMsg = getLastVisibleSessionMessage(session.id);
        const nextLastMessageId = lastMsg?.id;
        const nextPreview = lastMsg ? getChatMessagePreview(lastMsg) : "";
        const nextUpdatedAt = lastMsg?.createdAt || session.updatedAt;
        if (
            session.lastMessageId === nextLastMessageId
            && (session.lastMessagePreview || "") === nextPreview
            && session.updatedAt === nextUpdatedAt
        ) {
            return session;
        }
        changed = true;
        return {
            ...session,
            lastMessageId: nextLastMessageId,
            lastMessagePreview: nextPreview,
            updatedAt: nextUpdatedAt,
        };
    });
    return { items, changed };
}

/**
 * Hydrate in-memory caches from IndexedDB. Must be awaited once at app startup
 * before any chat data is accessed. Concurrent calls share the same promise;
 * a failed attempt allows the next call to retry.
 */
export function hydrateChatStorage(): Promise<void> {
    if (_hydrated || typeof window === "undefined") return Promise.resolve();
    if (_hydratePromise) return _hydratePromise;
    _hydratePromise = initChatDb().then(data => {
        const normalizedToolHistory = normalizeLegacyTextToolHistory(data.messages);
        const compacted = deduplicateBatchMetadataAndCompactHistory(normalizedToolHistory.items);
        _messagesCache = compacted.items;
        _nextMessageOrderCache = new Map();
        for (const message of _messagesCache) rememberMessageOrder(message);
        const allChanged = new Map<string, ChatMessage>();
        for (const msg of normalizedToolHistory.changedMessages) allChanged.set(msg.id, msg);
        for (const msg of compacted.changedMessages) allChanged.set(msg.id, msg);
        if (allChanged.size > 0) {
            dbPutMessages([...allChanged.values()]);
        }
        let normalizedContacts = normalizeChatContacts(data.contacts);
        const normalizedSessions = normalizeChatSessions(data.sessions);
        const redirectedMessages = redirectMessagesToPreferredSessions(normalizedSessions.redirects);
        const refreshedSessions = refreshSessionPreviewMetadata(normalizedSessions.items);
        normalizedContacts = restoreContactsForPrivateSessions(normalizedContacts.items, normalizedSessions.items);
        _contactsCache = normalizedContacts.items;
        _sessionsCache = refreshedSessions.items;
        if (normalizedContacts.changed) dbReplaceContacts(normalizedContacts.items);
        if (normalizedSessions.changed || redirectedMessages > 0 || refreshedSessions.changed) dbReplaceSessions(refreshedSessions.items);
        _hydrated = true;
    }).catch(err => {
        console.warn("[ChatStorage] hydration failed, will retry on next call:", err);
        _hydratePromise = null;
    });
    return _hydratePromise;
}

export function isChatStorageHydrated(): boolean {
    return _hydrated;
}

function _loadAllMessages(): ChatMessage[] {
    return _messagesCache;
}

// ── CRUD for Contacts ─────────────────────────
export function loadChatContacts(): ChatContact[] {
    let normalized = normalizeChatContacts(_contactsCache);
    normalized = restoreContactsForPrivateSessions(normalized.items, _sessionsCache);
    if (normalized.changed) {
        _contactsCache = normalized.items;
        if (_hydrated && typeof window !== "undefined") dbReplaceContacts(normalized.items);
    }
    return _contactsCache;
}

export function saveChatContacts(contacts: ChatContact[]) {
    const normalized = normalizeChatContacts(contacts);
    _contactsCache = normalized.items;
    if (!_hydrated && typeof window !== "undefined") {
        console.warn("[ChatStorage] saveChatContacts before hydration; using additive write to avoid replacing existing contacts.");
        dbPutContacts(normalized.items);
        return;
    }
    dbReplaceContacts(normalized.items);
}

export function addChatContact(characterId: string, ownerUserId?: string | null): ChatContact | null {
    // 任何一条"重新加上好友"的路径都会走到这里（通过好友申请、搜索添加、
    // 后台引擎重新建联系），统一在这里解除删除状态，不会漏。
    unmarkContactRemoved(characterId);
    const contacts = loadChatContacts();
    const resolvedOwner = ownerUserId
        ? (ownerUserId.startsWith("user:") ? ownerUserId : makeUserEntityId(ownerUserId))
        : (getActiveUserEntityId() || undefined);
    const defaultUid = resolveDefaultUserIdForCharacter(characterId, "chat");
    const defaultOwner = defaultUid ? makeUserEntityId(defaultUid) : undefined;
    const exists = contacts.find(c => {
        if (c.characterId !== characterId) return false;
        const contactOwner = c.ownerUserId
            ? (c.ownerUserId.startsWith("user:") ? c.ownerUserId : makeUserEntityId(c.ownerUserId))
            : defaultOwner;
        if (!resolvedOwner || !contactOwner) return true;
        return contactOwner === resolvedOwner;
    });
    if (exists) return null; // already exists

    const newContact: ChatContact = {
        id: `contact_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        characterId,
        ...(resolvedOwner ? { ownerUserId: resolvedOwner } : {}),
        addedAt: new Date().toISOString()
    };
    saveChatContacts([...contacts, newContact]);
    return newContact;
}

export function removeChatContact(characterId: string) {
    const contacts = loadChatContacts();
    saveChatContacts(contacts.filter(c => c.characterId !== characterId));
    markContactRemoved(characterId);
}

// ── CRUD for Sessions ─────────────────────────
export function loadChatSessions(): ChatSession[] {
    // 读取必须保持轻量。完整规范化与预览修复已在水合时执行；消息增删改路径
    // 会增量维护对应会话。旧实现每次读取都会为每个会话扫描并排序全部消息，
    // 发送事件、提示词组装和重试会反复触发，记录增多后会阻塞主线程。
    return _sessionsCache;
}

export function saveChatSessions(sessions: ChatSession[]) {
    const normalized = normalizeChatSessions(sessions);
    const redirectedMessages = redirectMessagesToPreferredSessions(normalized.redirects);
    // Duplicate repair can move messages to the surviving session. Recompute
    // previews only for that exceptional path; routine saves stay O(session).
    const refreshed = redirectedMessages > 0
        ? refreshSessionPreviewMetadata(normalized.items)
        : { items: normalized.items, changed: false };
    _sessionsCache = refreshed.items;
    if (!_hydrated && typeof window !== "undefined") {
        console.warn("[ChatStorage] saveChatSessions before hydration; using additive write to avoid replacing existing sessions.");
        dbPutSessions(refreshed.items);
        return;
    }
    if (normalized.changed || redirectedMessages > 0 || refreshed.changed) dbReplaceSessions(refreshed.items);
    else dbPutSessions(refreshed.items);
}

/** 为新建单聊/群聊推导规范参与方实体列表与主用户归属（小号写 alt:<id> 且同步记所属主用户）。 */
function buildNewSessionOwnershipFields(params: {
    isGroup: boolean;
    contactId: string;
    characterParticipantIds?: string[];
    userParticipantIds?: string[];
    chatAccountId?: string;
    isSpectator?: boolean;
    explicitOwnerUserId?: string | null;
    peerKind?: "character" | "user";
}): Pick<ChatSession, "entityParticipantIds" | "ownerUserIds" | "createdByUserId"> {
    const actor = getActiveChatActor();
    // 新建会话默认的“我”：优先显式指定 / 当前操作用户，未选定时降级回退角色默认绑定用户
    const fallbackUid = !params.isGroup && params.peerKind !== "user"
        ? resolveDefaultUserIdForCharacter(params.contactId, "chat")
        : resolveDefaultUserIdForCharacter(undefined, "group_chat");
    const altOwnerEntity = params.chatAccountId
        ? resolveOwnerUserEntityId(makeAltEntityId(params.chatAccountId))
        : null;
    const explicitOwnerEntity = params.explicitOwnerUserId
        ? makeUserEntityId(params.explicitOwnerUserId)
        : null;
    // 铁律 A/B：有显式归属或小号归属优先采用，否则采用当前操作用户，仅在极端缺失时回退角色显式绑定用户
    const ownerUserEntity = altOwnerEntity
        || explicitOwnerEntity
        || actor.ownerUserEntityId
        || (fallbackUid ? makeUserEntityId(fallbackUid) : null);
    const userActorEntity = params.chatAccountId
        ? makeAltEntityId(params.chatAccountId)
        : ownerUserEntity;

    if (params.isGroup) {
        const charEntities = (params.characterParticipantIds || []).map(id => {
            const parsed = parseEntityId(id);
            return parsed.kind === "unknown" ? makeCharEntityId(id) : parsed.canonicalId;
        });
        const selectedUserEntities = (params.userParticipantIds || []).map(id => {
            const parsed = parseEntityId(id);
            if (parsed.kind === "user" || parsed.kind === "alt") return parsed.canonicalId;
            return makeUserEntityId(id);
        });
        const groupUsers = params.isSpectator
            ? []
            : (selectedUserEntities.length > 0
                ? selectedUserEntities
                : (userActorEntity ? [userActorEntity] : []));
        const entityParticipantIds = dedupeEntityIds([
            ...groupUsers,
            ...charEntities,
        ]);
        const ownerUserIds = dedupeEntityIds([
            ...extractOwnerUserEntityIds(entityParticipantIds),
            ...(params.isSpectator && ownerUserEntity ? [ownerUserEntity] : []),
        ]);
        const creator = extractOwnerUserEntityIds(groupUsers)[0] || ownerUserEntity;
        return {
            ...(entityParticipantIds.length ? { entityParticipantIds } : {}),
            ...(ownerUserIds.length ? { ownerUserIds } : {}),
            ...(creator ? { createdByUserId: creator } : {}),
        };
    }

    const peerParsed = parseEntityId(params.contactId);
    const peerEntity = params.peerKind === "user"
        ? makeUserEntityId(peerParsed.rawId || params.contactId)
        : (peerParsed.kind === "unknown" ? makeCharEntityId(params.contactId) : peerParsed.canonicalId);
    const entityParticipantIds = dedupeEntityIds([userActorEntity, peerEntity]);
    const ownerUserIds = dedupeEntityIds([
        ...(ownerUserEntity ? [ownerUserEntity] : []),
        ...extractOwnerUserEntityIds(entityParticipantIds),
    ]);
    return {
        ...(entityParticipantIds.length ? { entityParticipantIds } : {}),
        ...(ownerUserIds.length ? { ownerUserIds } : {}),
        ...(ownerUserEntity ? { createdByUserId: ownerUserEntity } : {}),
    };
}

export function createOrGetSession(
    contactId: string,
    chatAccountId: string | null = loadChatScope().chatAccountId,
    options?: { ownerUserId?: string | null; peerKind?: "character" | "user" },
): ChatSession {
    const sessions = loadChatSessions();
    const normalizedAccountId = chatAccountId || undefined;
    const isPeerUser = options?.peerKind === "user" || contactId.startsWith("user:");
    const normalizedContactId = isPeerUser ? makeUserEntityId(contactId) : contactId;

    const actor = getActiveChatActor();
    const targetOwnerEntity = options?.ownerUserId
        ? makeUserEntityId(options.ownerUserId)
        : (normalizedAccountId
            ? resolveOwnerUserEntityId(makeAltEntityId(normalizedAccountId))
            : actor.ownerUserEntityId);

    const existing = sessions.find(s => {
        if (s.isGroup) return false;
        if ((s.chatAccountId || undefined) !== normalizedAccountId) return false;
        if (isPeerUser) {
            if (s.peerKind !== "user" && !s.contactId.startsWith("user:")) return false;
            const own = resolveSessionOwnership(s);
            return Boolean(
                targetOwnerEntity
                && own.participantIds.includes(targetOwnerEntity)
                && own.participantIds.includes(normalizedContactId),
            );
        }
        if (s.contactId !== normalizedContactId) return false;
        if (normalizedAccountId || !targetOwnerEntity) return true;
        // 阶段 B2：主号下不同用户对同一角色各自持有独立私聊会话；旧无 ownerUserIds 会话按默认绑定用户命中
        const own = resolveSessionOwnership(s);
        return own.ownerUserIds.includes(targetOwnerEntity);
    });
    if (existing) return existing;

    const ownership = buildNewSessionOwnershipFields({
        isGroup: false,
        contactId: normalizedContactId,
        chatAccountId: normalizedAccountId,
        explicitOwnerUserId: options?.ownerUserId,
        peerKind: isPeerUser ? "user" : "character",
    });
    const newSession: ChatSession = {
        id: `sess_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        contactId: normalizedContactId,
        ...(isPeerUser ? { peerKind: "user" as const } : {}),
        ...(normalizedAccountId ? { chatAccountId: normalizedAccountId } : {}),
        ...ownership,
        unreadCount: 0,
        updatedAt: new Date().toISOString(),
        isPinned: false,
        bilingualTranslationEnabled: true,
        collapseBilingualTranslation: true,
    };
    saveChatSessions([newSession, ...sessions]); // Prepend new session
    return newSession;
}

/** 解析一条会话的目标归属主用户实体 ID（优先会话自身 ownerUserIds，单聊缺省时回退角色默认绑定用户）。 */
export function resolveSessionTargetOwnerEntityId(session: ChatSession): string | null {
    const own = resolveSessionOwnership(session);
    if (own.ownerUserIds.length > 0) return own.ownerUserIds[0];
    if (!session.isGroup && session.peerKind !== "user" && !session.contactId.startsWith("user:")) {
        const defaultUid = resolveDefaultUserIdForCharacter(session.contactId, "chat");
        if (defaultUid) return makeUserEntityId(defaultUid);
    }
    return null;
}

/**
 * 供后台/角色主动发消息链路定位或创建私聊会话：
 * 绝不读取全局当前操作用户（activeActor），防止角色后台发消息串到正在操作的另一用户列表。
 * 优先级：显式指定 ownerUserId > 角色默认绑定用户对应主号会话 > 已有唯一/最近活跃主号会话 > 按默认绑定用户新建。
 */
export function findOrCreateCharacterSessionForOwner(
    characterId: string,
    options?: {
        ownerUserId?: string | null;
        preferExistingSession?: boolean;
        ensureContact?: boolean;
    },
): ChatSession {
    const sessions = loadChatSessions();
    const explicitOwner = options?.ownerUserId
        ? makeUserEntityId(options.ownerUserId)
        : null;
    const defaultUid = resolveDefaultUserIdForCharacter(characterId, "chat");
    const defaultOwner = defaultUid ? makeUserEntityId(defaultUid) : null;
    const desiredOwner = explicitOwner || defaultOwner;

    const mainPrivateSessions = sessions
        .filter(s => (
            !s.isGroup
            && !s.chatAccountId
            && s.peerKind !== "user"
            && !s.contactId.startsWith("user:")
            && s.contactId === characterId
        ))
        .sort((a, b) => getSessionActivityTime(b) - getSessionActivityTime(a));

    let matched: ChatSession | undefined;
    if (desiredOwner) {
        matched = mainPrivateSessions.find(s => resolveSessionOwnership(s).ownerUserIds.includes(desiredOwner));
    }
    // 仅当既未显式传 ownerUserId 且该角色也未显式绑定用户、且仅存在唯一主号会话时，才复用原会话，避免多用户环境下错串到最近活跃的另一用户
    if (!matched && !desiredOwner && options?.preferExistingSession !== false && mainPrivateSessions.length === 1) {
        matched = mainPrivateSessions[0];
    }

    if (matched) {
        if (options?.ensureContact) {
            const matchedOwner = resolveSessionTargetOwnerEntityId(matched) || desiredOwner;
            if (matchedOwner) addChatContact(characterId, matchedOwner);
        }
        return matched;
    }

    if (options?.ensureContact && desiredOwner) {
        addChatContact(characterId, desiredOwner);
    }
    return createOrGetSession(characterId, null, desiredOwner ? { ownerUserId: desiredOwner } : undefined);
}

export type ReassignPrivateSessionOwnerResult = {
    ok: boolean;
    error?: string;
    mode: "merged" | "reassigned" | "unchanged";
    targetSessionId: string;
    movedMessages: number;
    updatedMessages: number;
};

/**
 * 底层会话归属修正原语（供隔离自检串户一键修复与手动改归属调用）：
 * 将一条主号角色私聊的归属修改为 targetOwnerUserId；
 * 若目标用户下已存在同角色主号私聊且 mergeIntoExisting !== false，则把消息合并进目标会话并按时间重排。
 */
export function reassignPrivateSessionOwnerInStorage(
    sessionId: string,
    targetOwnerUserId: string,
    options?: {
        mergeIntoExisting?: boolean;
        updateUserMessagesOwner?: boolean;
    },
): ReassignPrivateSessionOwnerResult {
    const sourceSession = _sessionsCache.find(s => s.id === sessionId);
    if (!sourceSession) {
        return { ok: false, error: "未找到指定会话", mode: "unchanged", targetSessionId: sessionId, movedMessages: 0, updatedMessages: 0 };
    }
    if (sourceSession.isGroup || sourceSession.chatAccountId || sourceSession.peerKind === "user" || sourceSession.contactId.startsWith("user:")) {
        return { ok: false, error: "仅支持修正主号角色单聊会话", mode: "unchanged", targetSessionId: sessionId, movedMessages: 0, updatedMessages: 0 };
    }
    const rawTargetUid = extractRawUserId(targetOwnerUserId) || targetOwnerUserId.trim();
    if (!rawTargetUid) {
        return { ok: false, error: "目标用户无效", mode: "unchanged", targetSessionId: sessionId, movedMessages: 0, updatedMessages: 0 };
    }
    const targetOwnerEntity = makeUserEntityId(rawTargetUid);
    const charEntity = makeCharEntityId(sourceSession.contactId);
    const targetParticipants = dedupeEntityIds([targetOwnerEntity, charEntity]);
    const updateUserMsgs = options?.updateUserMessagesOwner !== false;
    const shouldMerge = options?.mergeIntoExisting !== false;

    const currentOwnership = resolveSessionOwnership(sourceSession);
    const existingTarget = _sessionsCache.find(s => (
        s.id !== sourceSession.id
        && !s.isGroup
        && !s.chatAccountId
        && s.peerKind !== "user"
        && !s.contactId.startsWith("user:")
        && s.contactId === sourceSession.contactId
        && resolveSessionOwnership(s).ownerUserIds.includes(targetOwnerEntity)
    ));

    if (!existingTarget && currentOwnership.ownerUserIds.length === 1 && currentOwnership.ownerUserIds[0] === targetOwnerEntity && !currentOwnership.isLegacyFallback) {
        return { ok: true, mode: "unchanged", targetSessionId: sourceSession.id, movedMessages: 0, updatedMessages: 0 };
    }

    // 确保目标用户下有该角色联系人
    addChatContact(sourceSession.contactId, targetOwnerEntity);

    const targetIdentity = loadUserIdentities().find(u => u.id === rawTargetUid);

    if (existingTarget && shouldMerge) {
        const moved: ChatMessage[] = [];
        let updatedMessages = 0;
        for (const msg of _messagesCache) {
            if (msg.sessionId !== sourceSession.id) continue;
            msg.sessionId = existingTarget.id;
            msg.participantIds = targetParticipants;
            if (msg.role === "user" && updateUserMsgs) {
                msg.senderId = targetOwnerEntity;
                msg.senderOwnerUserId = targetOwnerEntity;
                msg.senderEntityId = targetOwnerEntity;
                if (targetIdentity?.name) msg.senderName = targetIdentity.name;
            }
            if (msg.senderId) {
                msg.recipientIds = targetParticipants.filter(id => id !== msg.senderId);
            } else {
                msg.recipientIds = targetParticipants;
            }
            moved.push(msg);
            updatedMessages += 1;
        }

        // 合并后按时间重排目标会话全部消息顺序，避免新旧消息乱序
        const targetMessages = _messagesCache
            .filter(m => m.sessionId === existingTarget.id)
            .sort((a, b) => {
                const ta = parseIsoTime(a.createdAt);
                const tb = parseIsoTime(b.createdAt);
                if (ta !== tb) return ta - tb;
                return (a.order ?? 0) - (b.order ?? 0);
            });
        const reordered: ChatMessage[] = [];
        targetMessages.forEach((m, index) => {
            const nextOrder = index + 1;
            if (m.order !== nextOrder) {
                m.order = nextOrder;
                reordered.push(m);
            }
        });
        const dirtyById = new Map<string, ChatMessage>();
        for (const m of moved) dirtyById.set(m.id, m);
        for (const m of reordered) dirtyById.set(m.id, m);
        if (dirtyById.size > 0) {
            dbPutMessages(Array.from(dirtyById.values()));
        }

        // 确保目标会话拥有显式规范归属，并移除被合并的源会话
        const nextSessions = _sessionsCache
            .filter(s => s.id !== sourceSession.id)
            .map(s => s.id === existingTarget.id
                ? {
                    ...s,
                    entityParticipantIds: targetParticipants,
                    ownerUserIds: [targetOwnerEntity],
                    createdByUserId: s.createdByUserId || targetOwnerEntity,
                }
                : s);
        const refreshed = refreshSessionPreviewMetadata(nextSessions);
        _sessionsCache = refreshed.items;
        dbReplaceSessions(refreshed.items);

        if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: existingTarget.id } }));
        }
        return {
            ok: true,
            mode: "merged",
            targetSessionId: existingTarget.id,
            movedMessages: moved.length,
            updatedMessages,
        };
    }

    // 原地修改归属
    const dirtyMsgs: ChatMessage[] = [];
    for (const msg of _messagesCache) {
        if (msg.sessionId !== sourceSession.id) continue;
        msg.participantIds = targetParticipants;
        if (msg.role === "user" && updateUserMsgs) {
            msg.senderId = targetOwnerEntity;
            msg.senderOwnerUserId = targetOwnerEntity;
            msg.senderEntityId = targetOwnerEntity;
            if (targetIdentity?.name) msg.senderName = targetIdentity.name;
        }
        msg.recipientIds = msg.senderId
            ? targetParticipants.filter(id => id !== msg.senderId)
            : targetParticipants;
        dirtyMsgs.push(msg);
    }
    if (dirtyMsgs.length > 0) {
        dbPutMessages(dirtyMsgs);
    }

    const updatedSessions = _sessionsCache.map(s => s.id === sourceSession.id
        ? {
            ...s,
            entityParticipantIds: targetParticipants,
            ownerUserIds: [targetOwnerEntity],
            createdByUserId: targetOwnerEntity,
        }
        : s);
    saveChatSessions(updatedSessions);

    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: sourceSession.id } }));
    }
    return {
        ok: true,
        mode: "reassigned",
        targetSessionId: sourceSession.id,
        movedMessages: 0,
        updatedMessages: dirtyMsgs.length,
    };
}

export function createGroupSession(
    groupName: string,
    participantIds: string[],
    options?: { isSpectator?: boolean; userParticipantIds?: string[] },
): ChatSession {
    const sessions = loadChatSessions();
    const isSpectator = options?.isSpectator === true;
    const chatAccountId = loadChatScope().chatAccountId || undefined;
    const ownership = buildNewSessionOwnershipFields({
        isGroup: true,
        contactId: "",
        characterParticipantIds: participantIds,
        userParticipantIds: options?.userParticipantIds,
        chatAccountId,
        isSpectator,
    });
    const firstSelectedUserEntity = !isSpectator && ownership.entityParticipantIds
        ? ownership.entityParticipantIds.find(id => {
            const kind = parseEntityId(id).kind;
            return kind === "user" || kind === "alt";
        })
        : undefined;
    const newSession: ChatSession = {
        id: `sess_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        contactId: `group_${Date.now()}`, // synthetic contactId for group
        ...(chatAccountId ? { chatAccountId } : {}),
        ...ownership,
        unreadCount: 0,
        updatedAt: new Date().toISOString(),
        isPinned: false,
        bilingualTranslationEnabled: true,
        collapseBilingualTranslation: true,
        visionImagePromptLimit: DEFAULT_VISION_IMAGE_PROMPT_LIMIT,
        isGroup: true,
        groupName,
        participantIds,
        // 围观群用户不在群内，群主落在第一位成员头上；多用户群优先记真实用户实体 ID
        groupOwnerId: isSpectator ? participantIds[0] : (firstSelectedUserEntity || "self"),
        ...(isSpectator ? { isSpectator: true } : {}),
    };
    saveChatSessions([newSession, ...sessions]);
    return newSession;
}

/** 统一观察者入口（会话级一次判定，不逐条消息评估）：读取对观察者可见的会话列表。 */
export function loadChatSessionsForObserver(
    observer: DataObserver,
): Array<{ session: ChatSession; decision: VisibilityDecision }> {
    return filterSessionsForObserver(loadChatSessions(), observer);
}

/** 统一观察者入口（会话级一次判定）：读取对观察者可见的会话消息。 */
export function loadChatMessagesForObserver(
    sessionId: string,
    observer: DataObserver,
    limit?: number,
): { decision: VisibilityDecision | null; messages: ChatMessage[] } {
    const session = _sessionsCache.find(item => item.id === sessionId);
    if (!session) return { decision: null, messages: [] };
    const rawMessages = loadChatMessages(sessionId, limit);
    return gateSessionMessagesForObserver(session, rawMessages, observer);
}

function preserveDeletedChatMessages(
    session: ChatSession | undefined,
    messages: ChatMessage[],
    preserveShortTermMemory?: boolean,
    onlyUnsummarized?: boolean,
): void {
    if (!session || messages.length === 0) return;
    preserveChatMessagesToShortTermMemory(session, messages, {
        preserve: preserveShortTermMemory,
        onlyUnsummarized,
        resolveUserName: (characterId) => resolveChatAccountUserIdentity(
            session.chatAccountId,
            characterId,
            session.isGroup ? "group_chat" : "chat",
        )?.name,
    });
}

export function deleteChatSession(sessionId: string, options?: { preserveShortTermMemory?: boolean }) {
    const sessions = loadChatSessions();
    const targetSession = sessions.find(s => s.id === sessionId);
    if (targetSession) {
        preserveDeletedChatMessages(
            targetSession,
            _messagesCache.filter(m => m.sessionId === sessionId),
            options?.preserveShortTermMemory,
        );
    }
    const filtered = sessions.filter(s => s.id !== sessionId);
    saveChatSessions(filtered);
    dbDeleteSession(sessionId);
    clearChatSessionMessages(sessionId, { preserveShortTermMemory: false }); // Cleanup associated messages
}

// 把一个会话的全部消息挪到另一个会话名下（重复会话合并用）。
// 两边的 order 序号各自从 0 起，直接混排会串位，挪完后按时间重排目标会话。
export function reassignChatSessionMessages(fromSessionId: string, toSessionId: string): number {
    if (fromSessionId === toSessionId) return 0;
    const changed: ChatMessage[] = [];
    _messagesCache = _messagesCache.map(message => {
        if (message.sessionId !== fromSessionId) return message;
        const updated = { ...message, sessionId: toSessionId };
        changed.push(updated);
        return updated;
    });
    if (changed.length === 0) return 0;
    dbPutMessages(changed);
    reindexSessionMessageOrdersByTime(toSessionId);
    return changed.length;
}

// ── CRUD for Messages ─────────────────────────
export function loadChatMessages(sessionId: string, limit?: number): ChatMessage[] {
    const all = getSortedSessionMessages(sessionId);
    if (limit && limit < all.length) return all.slice(-limit);
    return all;
}

function createMessageId(): string {
    return `msg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

export function createResponseBatchId(): string {
    return `resp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

export function createResponseRoundId(): string {
    return `round_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

export function createToolExecutionId(): string {
    return `toolrun_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

export type PushChatMessageInput = Omit<ChatMessage, "id" | "createdAt" | "status"> & {
    status?: ChatMessageStatus;
    createdAt?: string;
};

function prepareChatMessageForPersist(
    msg: PushChatMessageInput,
    ownerSession: ChatSession | undefined,
    ownerSessionOwnership: ReturnType<typeof resolveSessionOwnership> | null,
    defaultCreatedAt?: string,
): ChatMessage {
    let newMsg: ChatMessage = {
        ...msg,
        id: createMessageId(),
        createdAt: msg.createdAt || defaultCreatedAt || new Date().toISOString(),
        order: getNextMessageOrder(msg.sessionId),
        status: msg.status || "sent"
    };
    if (newMsg.role === "user" && !newMsg.senderName) {
        let resolvedSenderName: string | undefined;
        if (ownerSession && !ownerSession.isGroup && !ownerSession.chatAccountId && ownerSessionOwnership?.ownerUserIds[0]) {
            const rawOwnerUid = extractRawUserId(ownerSessionOwnership.ownerUserIds[0]);
            const matchedIdentity = rawOwnerUid ? loadUserIdentities().find(u => u.id === rawOwnerUid) : undefined;
            resolvedSenderName = matchedIdentity?.name;
        }
        if (!resolvedSenderName) {
            const identity = resolveChatAccountUserIdentity(ownerSession?.chatAccountId, ownerSession?.isGroup ? undefined : ownerSession?.contactId, ownerSession?.isGroup ? "group_chat" : "chat");
            resolvedSenderName = identity?.name;
        }
        newMsg.senderName = resolvedSenderName || ownerSession?.userNickname || "用户";
    }

    // 阶段 A 多用户隔离：为新写入消息自动补齐真实 senderId / senderOwnerUserId / recipientIds / participantIds
    if (ownerSession && ownerSessionOwnership) {
        const sessionOwnership = ownerSessionOwnership;
        if (!newMsg.participantIds?.length && sessionOwnership.participantIds.length > 0) {
            newMsg.participantIds = sessionOwnership.participantIds;
        }
        if (!newMsg.senderId) {
            if (newMsg.role === "user") {
                const actor = getActiveChatActor();
                if (ownerSession.chatAccountId) {
                    newMsg.senderId = makeAltEntityId(ownerSession.chatAccountId);
                    newMsg.senderOwnerUserId = resolveOwnerUserEntityId(newMsg.senderId)
                        || sessionOwnership.ownerUserIds[0]
                        || actor.ownerUserEntityId;
                } else {
                    // 主号单聊优先归属会话所有者，防止后台动作在切换当前操作用户时串写 senderId；群聊保留当前操作用户优先
                    const userEntity = !ownerSession.isGroup
                        ? (sessionOwnership.ownerUserIds[0] || actor.ownerUserEntityId || getActiveUserEntityId())
                        : (actor.ownerUserEntityId || sessionOwnership.ownerUserIds[0] || getActiveUserEntityId());
                    if (userEntity) {
                        newMsg.senderId = userEntity;
                        newMsg.senderOwnerUserId = userEntity;
                    }
                }
            } else if (newMsg.role === "assistant") {
                const charId = newMsg.senderCharacterId || (!ownerSession.isGroup ? ownerSession.contactId : "");
                if (charId) {
                    const parsed = parseEntityId(charId);
                    newMsg.senderId = parsed.kind === "unknown" ? makeCharEntityId(charId) : parsed.canonicalId;
                }
            } else if (newMsg.role === "system") {
                newMsg.senderId = "system";
            }
        } else if (!newMsg.senderOwnerUserId) {
            const ownerEntity = resolveOwnerUserEntityId(newMsg.senderId);
            if (ownerEntity) newMsg.senderOwnerUserId = ownerEntity;
        }
        if (!newMsg.recipientIds?.length && sessionOwnership.participantIds.length > 0) {
            newMsg.recipientIds = newMsg.senderId
                ? sessionOwnership.participantIds.filter(id => id !== newMsg.senderId)
                : sessionOwnership.participantIds;
        }
    }

    // 聊天插件织入点：消息落库前同步改写（全部消息路径都会经过这里）
    const pluginResult = runChatPluginTransformSync("message.beforePersist", { message: newMsg });
    if (pluginResult.message && typeof pluginResult.message === "object" && pluginResult.message.id === newMsg.id) {
        newMsg = pluginResult.message;
    }

    // 仿真拉黑（私聊）：
    // 1. 用户把角色拉黑后，角色发出去的消息被用户拒收（气泡右侧红感叹号）；
    // 2. 角色把用户反向拉黑后，用户发出去的消息被角色拒收（气泡左侧红感叹号）。
    // 统一在落库入口处理，覆盖聊天页发送、后台生成、follow-up 等全部路径。
    if (newMsg.role === "assistant") {
        if (ownerSession && !ownerSession.isGroup && ownerSession.isBlacklisted) {
            newMsg.status = "rejected";
            newMsg.mediaData = {
                ...newMsg.mediaData,
                rejectedDirection: "user_blocked_char",
            };
        }
    } else if (
        newMsg.role === "user"
        && ownerSession
        && !ownerSession.isGroup
        && ownerSession.peerKind !== "user"
        && ownerSession.contactId
        && loadChatAppSettings().livingInteractionEnabled !== false
    ) {
        const livingScopeId = resolveLivingRelationScopeId({
            chatAccountId: ownerSession.chatAccountId,
            ownerUserEntityId: ownerSessionOwnership?.ownerUserIds[0] || newMsg.senderOwnerUserId || newMsg.senderId,
        });
        if (getChatLivingRelationState(livingScopeId, ownerSession.contactId).blockedByCharacter) {
            newMsg.status = "rejected";
            newMsg.mediaData = {
                ...newMsg.mediaData,
                rejectedDirection: "char_blocked_user",
            };
        }
    }

    return newMsg;
}

export function pushChatMessage(msg: PushChatMessageInput): ChatMessage {
    const ownerSession = _sessionsCache.find(item => item.id === msg.sessionId);
    const ownerSessionOwnership = ownerSession ? resolveSessionOwnership(ownerSession) : null;
    const newMsg = prepareChatMessageForPersist(msg, ownerSession, ownerSessionOwnership);

    _messagesCache.push(newMsg);
    rememberMessageOrder(newMsg);
    dbPutMessage(newMsg);
    resolvePendingAvatarRecommendation(newMsg);

    // Auto update session last message only for records that can produce a list preview.
    // 优化：直接增量更新内存会话缓存并异步写单条，避免每次发送都走 loadChatSessions +
    // saveChatSessions 触发全量会话预览重算（会话/消息多了以后会明显卡顿）。
    const preview = getChatMessagePreview(newMsg);
    const sessIdx = _sessionsCache.findIndex(s => s.id === msg.sessionId);
    if (sessIdx !== -1 && isSessionPreviewCandidate(newMsg)) {
        const target = _sessionsCache[sessIdx];
        target.lastMessageId = newMsg.id;
        if (preview) target.lastMessagePreview = preview;
        target.updatedAt = newMsg.createdAt;
        if (
            newMsg.role === "assistant"
            && (_activeChatSessionId !== newMsg.sessionId
                || (typeof document !== "undefined" && document.visibilityState !== "visible"))
        ) {
            target.unreadCount = Math.max(0, target.unreadCount || 0) + 1;
        }
        dbPutSessions([target]);
    } else if (sessIdx === -1) {
        // 缓存未命中（极端情况）：回退全量路径，保证列表预览仍会刷新
        const sessions = loadChatSessions();
        const idx2 = sessions.findIndex(s => s.id === msg.sessionId);
        if (idx2 !== -1 && isSessionPreviewCandidate(newMsg)) {
            sessions[idx2].lastMessageId = newMsg.id;
            if (preview) sessions[idx2].lastMessagePreview = preview;
            sessions[idx2].updatedAt = newMsg.createdAt;
            if (
                newMsg.role === "assistant"
                && (_activeChatSessionId !== newMsg.sessionId
                    || (typeof document !== "undefined" && document.visibilityState !== "visible"))
            ) {
                sessions[idx2].unreadCount = Math.max(0, sessions[idx2].unreadCount || 0) + 1;
            }
            saveChatSessions(sessions);
        }
    }

    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(CHAT_MESSAGE_PUSHED_EVENT, { detail: { message: newMsg } }));
    }
    emitChatPluginEvent("message.persisted", { message: newMsg });

    return newMsg;
}

/**
 * 批量落盘一组消息（群聊单轮多条气泡专用）：
 * 1 次 bulkPut 写 IndexedDB、1 次更新会话预览与未读计数、1 次事件广播，
 * 彻底消除逐条显现导致的写盘风暴与后台列表 N 次重绘。
 */
export function pushChatMessagesBatch(msgs: PushChatMessageInput[]): ChatMessage[] {
    if (msgs.length === 0) return [];
    if (msgs.length === 1) return [pushChatMessage(msgs[0])];

    const sessionById = new Map<string, ChatSession>();
    const ownershipBySessionId = new Map<string, ReturnType<typeof resolveSessionOwnership> | null>();
    const baseTime = Date.now();
    const inserted: ChatMessage[] = [];

    for (let i = 0; i < msgs.length; i += 1) {
        const input = msgs[i];
        let ownerSession = sessionById.get(input.sessionId);
        if (ownerSession === undefined && !ownershipBySessionId.has(input.sessionId)) {
            ownerSession = _sessionsCache.find(item => item.id === input.sessionId);
            if (ownerSession) sessionById.set(input.sessionId, ownerSession);
            ownershipBySessionId.set(input.sessionId, ownerSession ? resolveSessionOwnership(ownerSession) : null);
        }
        const ownership = ownershipBySessionId.get(input.sessionId) ?? null;
        const newMsg = prepareChatMessageForPersist(
            input,
            ownerSession,
            ownership,
            new Date(baseTime + i).toISOString(),
        );
        _messagesCache.push(newMsg);
        rememberMessageOrder(newMsg);
        inserted.push(newMsg);
    }

    dbPutMessages(inserted);
    for (const msg of inserted) {
        resolvePendingAvatarRecommendation(msg);
    }

    const lastPreviewBySession = new Map<string, ChatMessage>();
    const unreadDeltaBySession = new Map<string, number>();
    const isHiddenPage = typeof document !== "undefined" && document.visibilityState !== "visible";
    for (const msg of inserted) {
        if (!isSessionPreviewCandidate(msg)) continue;
        lastPreviewBySession.set(msg.sessionId, msg);
        if (msg.role === "assistant" && (_activeChatSessionId !== msg.sessionId || isHiddenPage)) {
            unreadDeltaBySession.set(msg.sessionId, (unreadDeltaBySession.get(msg.sessionId) || 0) + 1);
        }
    }

    const dirtySessions: ChatSession[] = [];
    for (const [sessionId, lastMsg] of lastPreviewBySession) {
        const preview = getChatMessagePreview(lastMsg);
        const target = _sessionsCache.find(s => s.id === sessionId);
        if (!target) continue;
        target.lastMessageId = lastMsg.id;
        if (preview) target.lastMessagePreview = preview;
        target.updatedAt = lastMsg.createdAt;
        const unreadDelta = unreadDeltaBySession.get(sessionId) || 0;
        if (unreadDelta > 0) {
            target.unreadCount = Math.max(0, target.unreadCount || 0) + unreadDelta;
        }
        dirtySessions.push(target);
    }
    if (dirtySessions.length > 0) {
        dbPutSessions(dirtySessions);
    }

    if (typeof window !== "undefined") {
        const lastInserted = inserted[inserted.length - 1];
        window.dispatchEvent(new CustomEvent(CHAT_MESSAGE_PUSHED_EVENT, {
            detail: { message: lastInserted, messages: inserted, sessionId: lastInserted.sessionId },
        }));
    }
    for (const msg of inserted) {
        emitChatPluginEvent("message.persisted", { message: msg });
    }

    return inserted;
}

export function upsertImportedChatMessage(msg: ChatMessage): { message: ChatMessage; inserted: boolean } {
    const existing = _messagesCache.find(item => item.id === msg.id);
    if (existing) return { message: existing, inserted: false };

    const newMsg: ChatMessage = {
        ...msg,
        status: msg.status || "sent",
        createdAt: msg.createdAt || new Date().toISOString(),
        order: typeof msg.order === "number" ? msg.order : getNextMessageOrder(msg.sessionId),
    };

    _messagesCache.push(newMsg);
    rememberMessageOrder(newMsg);
    dbPutMessage(newMsg);

    // 只有真正可能成为「最后一条可见消息」时才做全量预览刷新：
    // loadChatSessions() 会遍历全部会话并对整张消息缓存排序，逐条导入
    // （云同步拉取等循环调用）时会退化成 O(条数 × 会话数 × 消息数 log 消息数)。
    if (isSessionPreviewCandidate(newMsg)) {
        const preview = getChatMessagePreview(newMsg);
        const sessions = loadChatSessions();
        const sessIdx = sessions.findIndex(s => s.id === newMsg.sessionId);
        if (sessIdx !== -1) {
            const currentLast = getLastVisibleSessionMessage(newMsg.sessionId);
            if (!currentLast || currentLast.id === newMsg.id) {
                sessions[sessIdx].lastMessageId = newMsg.id;
                if (preview) sessions[sessIdx].lastMessagePreview = preview;
                sessions[sessIdx].updatedAt = newMsg.createdAt;
                saveChatSessions(sessions);
            }
        }
    }

    return { message: newMsg, inserted: true };
}

// 批量导入（聊天记录迁移专用）。旧的逐条 upsert 路径每条消息都会触发
// loadChatSessions() 的全量预览重算（每个会话都对整张消息缓存做一次
// filter+sort），并且目标会话 updatedAt 变化会让 sessions 表排队一次
// clear+bulkPut 事务——几千条记录就能把主线程冻结数分钟、堆积上千个清表
// 事务，中途任何一次失败/杀进程/配额满都可能把会话表写坏（「导入后数据
// 被清空、小手机回到初始状态」事故的直接来源）。
// 这里改为：一次性去重、一次分块等待落库（失败上抛）、最后只刷新一次
// 受影响会话的预览，不再触碰其余会话。
export async function bulkUpsertImportedMessages(
    messages: ChatMessage[],
): Promise<{ insertedCount: number; skippedCount: number }> {
    if (messages.length === 0) return { insertedCount: 0, skippedCount: 0 };

    const existingIds = new Set(_messagesCache.map(item => item.id));
    const seenBatchRaw = new Set<string>();
    const seenRoundEditable = new Set<string>();
    for (const item of _messagesCache) {
        if (item.responseBatchId && item.rawResponseText !== undefined) {
            seenBatchRaw.add(`${item.sessionId}\u0000${item.responseBatchId}`);
        }
        if (item.responseRoundId && item.editableResponseText !== undefined) {
            seenRoundEditable.add(`${item.sessionId}\u0000${item.responseRoundId}`);
        }
    }
    const nextOrderBySession = new Map<string, number>();
    const inserted: ChatMessage[] = [];
    let skippedCount = 0;

    for (const source of messages) {
        if (existingIds.has(source.id)) {
            skippedCount += 1;
            continue;
        }
        let order = getStableMessageOrder(source);
        if (order === null) {
            const sessionId = source.sessionId || "";
            const next = nextOrderBySession.get(sessionId) ?? getNextMessageOrder(sessionId);
            nextOrderBySession.set(sessionId, next + 1);
            order = next;
        }
        let rawResponseText = source.rawResponseText;
        if (source.responseBatchId && rawResponseText !== undefined) {
            const batchKey = `${source.sessionId}\u0000${source.responseBatchId}`;
            if (seenBatchRaw.has(batchKey)) rawResponseText = undefined;
            else seenBatchRaw.add(batchKey);
        }
        let editableResponseText = source.editableResponseText;
        if (source.responseRoundId && editableResponseText !== undefined) {
            const roundKey = `${source.sessionId}\u0000${source.responseRoundId}`;
            if (seenRoundEditable.has(roundKey)) editableResponseText = undefined;
            else seenRoundEditable.add(roundKey);
        }
        const newMsg: ChatMessage = {
            ...source,
            rawResponseText,
            editableResponseText,
            status: source.status || "sent",
            createdAt: source.createdAt || new Date().toISOString(),
            order,
        };
        existingIds.add(newMsg.id);
        inserted.push(newMsg);
    }

    if (inserted.length === 0) return { insertedCount: 0, skippedCount };

    // concat 而不是 push(...arr)：超大数组（数万条）展开会触发 RangeError。
    _messagesCache = _messagesCache.concat(inserted);
    for (const message of inserted) rememberMessageOrder(message);
    // 可等待、分块、错误上抛的真实落库；失败时调用方能感知并提示用户，
    // 而不是内存里「导入成功」、重启后数据消失。
    await dbBulkPutMessages(inserted);

    // 会话预览 / updatedAt 只在全部落库后统一刷新一次。
    const affectedSessionIds = new Set(inserted.map(msg => msg.sessionId));
    const sessions = loadChatSessions();
    let sessionsChanged = false;
    for (const sessionId of affectedSessionIds) {
        const sessIdx = sessions.findIndex(s => s.id === sessionId);
        if (sessIdx === -1) continue;
        const currentLast = getLastVisibleSessionMessage(sessionId);
        if (!currentLast) continue;
        const preview = getChatMessagePreview(currentLast);
        if (
            sessions[sessIdx].lastMessageId === currentLast.id
            && (sessions[sessIdx].lastMessagePreview || "") === preview
            && sessions[sessIdx].updatedAt === currentLast.createdAt
        ) continue;
        sessions[sessIdx].lastMessageId = currentLast.id;
        if (preview) sessions[sessIdx].lastMessagePreview = preview;
        sessions[sessIdx].updatedAt = currentLast.createdAt;
        sessionsChanged = true;
    }
    if (sessionsChanged) saveChatSessions(sessions);

    return { insertedCount: inserted.length, skippedCount };
}

function removeFirstExactResponsePart(rawResponseText: string, content: string): string {
    const part = content.trim();
    if (!part) return rawResponseText;
    const index = rawResponseText.indexOf(part);
    if (index === -1) return rawResponseText;
    return `${rawResponseText.slice(0, index)}${rawResponseText.slice(index + part.length)}`
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

function formatStateValuesForRaw(stateValues?: StateValue[]): string {
    if (!stateValues || stateValues.length === 0) return "";
    return stateValues.map(item => `[${item.name}:${item.value}]`).join("");
}

function messageToEditableRawPart(message: ChatMessage): string {
    if (message.mediaType === "tool_notice" || message.mediaType === "tool_result") return "";
    if (message.mediaType === "poke") {
        const sender = message.mediaData?.pokeSender?.trim();
        const target = message.mediaData?.pokeTarget?.trim();
        if (sender && target) return `[${sender}拍了拍${target}]`;
    }
    if (message.mediaType === "image") {
        const label = message.mediaData?.label?.trim() || message.content.trim();
        if (label) return `[照片:${label}]`;
    }
    return message.content.trim();
}

function rebuildEditableRawFromRemainingBatch(messages: ChatMessage[]): string {
    const sorted = [...messages]
        .filter(message => message.role === "assistant")
        .sort(compareChatMessages);
    if (sorted.length === 0) return "";

    const metaCarrier = sorted.find(message =>
        (message.stateValues && message.stateValues.length > 0)
        || message.statusPanel
        || message.innerMonologue
    );
    const headerParts = [
        formatStateValuesForRaw(metaCarrier?.stateValues),
        metaCarrier?.statusPanel ? `[状态栏]${metaCarrier.statusPanel}[/状态栏]` : "",
        metaCarrier?.innerMonologue ? `[内心]${metaCarrier.innerMonologue}[/内心]` : "",
    ].filter(Boolean);
    const bodyParts = sorted
        .map(messageToEditableRawPart)
        .filter(part => part.length > 0);

    return [...headerParts, ...bodyParts].join("\n\n").trim();
}

function normalizeParsedRawPartForCompare(part: ReturnType<typeof parseAIResponse>["parts"][number]): string {
    if (part.mediaType === "poke") {
        const sender = part.mediaData?.pokeSender?.trim();
        const target = part.mediaData?.pokeTarget?.trim();
        return sender && target ? `${sender} 拍了拍 ${target}` : "";
    }
    if (part.mediaType === "image") {
        return part.mediaData?.label?.trim() || part.content.trim();
    }
    return part.content.trim();
}

function rawTextStillContainsDeletedPart(rawText: string, deleted: ChatMessage): boolean {
    const deletedText = deleted.content.trim();
    if (deletedText && rawText.includes(deletedText)) return true;
    try {
        return parseAIResponse(rawText, []).parts.some(part => {
            if (deleted.mediaType === "poke" && part.mediaType === "poke") return true;
            const normalized = normalizeParsedRawPartForCompare(part);
            if (!normalized) return false;
            return normalized === deletedText
                || (!!deletedText && normalized.includes(deletedText))
                || (!!deleted.mediaData?.label && normalized.includes(String(deleted.mediaData.label)));
        });
    } catch {
        return false;
    }
}

function syncDeletedResponseBatchMetadata(deletedMessages: ChatMessage[]): void {
    const deletedByBatch = new Map<string, ChatMessage[]>();
    const deletedByRound = new Map<string, ChatMessage[]>();
    for (const message of deletedMessages) {
        if (message.responseBatchId) {
            const key = `${message.sessionId}\u0000${message.responseBatchId}`;
            const batch = deletedByBatch.get(key) || [];
            batch.push(message);
            deletedByBatch.set(key, batch);
        }
        if (message.responseRoundId) {
            const key = `${message.sessionId}\u0000${message.responseRoundId}`;
            const round = deletedByRound.get(key) || [];
            round.push(message);
            deletedByRound.set(key, round);
        }
    }

    const changed = new Map<string, ChatMessage>();
    for (const [key, deletedBatch] of deletedByBatch) {
        const separatorIndex = key.indexOf("\u0000");
        const sessionId = key.slice(0, separatorIndex);
        const responseBatchId = key.slice(separatorIndex + 1);
        const remainingBatch = _messagesCache.filter(message =>
            message.sessionId === sessionId && message.responseBatchId === responseBatchId
        );
        const rawCarrier = remainingBatch.find(message => message.rawResponseText !== undefined)
            || deletedBatch.find(message => message.rawResponseText !== undefined);
        if (rawCarrier?.rawResponseText === undefined) continue;

        const assistantDeleted = [...deletedBatch].sort(compareChatMessages).filter(deleted =>
            deleted.role === "assistant"
            && deleted.mediaType !== "tool_notice"
            && deleted.mediaType !== "tool_result"
        );
        let nextRaw = rawCarrier.rawResponseText;
        let needsRebuild = remainingBatch.some(message => message.role === "assistant") && assistantDeleted.length > 0;
        for (const deleted of assistantDeleted) {
            const before = nextRaw;
            nextRaw = removeFirstExactResponsePart(nextRaw, deleted.content);
            if (nextRaw === before && rawTextStillContainsDeletedPart(nextRaw, deleted)) {
                needsRebuild = true;
            }
        }
        if (needsRebuild) {
            const rebuilt = rebuildEditableRawFromRemainingBatch(remainingBatch);
            if (rebuilt) nextRaw = rebuilt;
        }
        const sortedRemainingBatch = [...remainingBatch].sort(compareChatMessages);
        const batchAnchor = sortedRemainingBatch[0];
        if (!batchAnchor) continue;
        for (const message of sortedRemainingBatch) {
            const desiredRaw = message.id === batchAnchor.id ? nextRaw : undefined;
            if (message.rawResponseText === desiredRaw) continue;
            changed.set(message.id, { ...message, rawResponseText: desiredRaw });
        }
    }

    for (const [key, deletedRound] of deletedByRound) {
        const separatorIndex = key.indexOf("\u0000");
        const sessionId = key.slice(0, separatorIndex);
        const responseRoundId = key.slice(separatorIndex + 1);
        const remainingRound = _messagesCache.filter(message =>
            message.sessionId === sessionId && message.responseRoundId === responseRoundId
        );
        const editableCarrier = remainingRound.find(message => message.editableResponseText !== undefined)
            || deletedRound.find(message => message.editableResponseText !== undefined);
        if (editableCarrier?.editableResponseText === undefined) continue;

        let nextEditable = editableCarrier.editableResponseText;
        for (const deleted of [...deletedRound].sort(compareChatMessages)) {
            if (
                deleted.role !== "assistant"
                || deleted.mediaType === "tool_notice"
                || deleted.mediaType === "tool_result"
            ) continue;
            nextEditable = removeFirstExactResponsePart(nextEditable, deleted.content);
        }
        const sortedRemainingRound = [...remainingRound].sort(compareChatMessages);
        const roundAnchor = sortedRemainingRound[0];
        if (!roundAnchor) continue;
        for (const message of sortedRemainingRound) {
            const desiredEditable = message.id === roundAnchor.id ? nextEditable : undefined;
            if (message.editableResponseText === desiredEditable) continue;
            const current = changed.get(message.id) || message;
            changed.set(message.id, { ...current, editableResponseText: desiredEditable });
        }
    }

    if (changed.size === 0) return;
    _messagesCache = _messagesCache.map(message => changed.get(message.id) || message);
    dbPutMessages([...changed.values()]);
}

function expandToolExecutionDeleteSet(messages: ChatMessage[]): ChatMessage[] {
    const toolExecutionIds = new Set(
        messages
            .map(message => message.toolExecutionId)
            .filter((id): id is string => !!id),
    );
    if (toolExecutionIds.size === 0) return messages;

    const messageIds = new Set(messages.map(message => message.id));
    const sessionIds = new Set(messages.map(message => message.sessionId));
    const expanded = [...messages];
    for (const message of _messagesCache) {
        if (
            messageIds.has(message.id)
            || !sessionIds.has(message.sessionId)
            || !message.toolExecutionId
            || !toolExecutionIds.has(message.toolExecutionId)
        ) continue;
        messageIds.add(message.id);
        expanded.push(message);
    }
    return expanded;
}

export function deleteChatMessage(messageId: string, options?: { preserveShortTermMemory?: boolean }) {
    const targetMsg = _messagesCache.find(m => m.id === messageId);
    if (!targetMsg) return;
    const sessionId = targetMsg.sessionId;

    const deletedMessages = expandToolExecutionDeleteSet([targetMsg]);
    const targetSession = _sessionsCache.find(s => s.id === sessionId) ?? loadChatSessions().find(s => s.id === sessionId);
    preserveDeletedChatMessages(targetSession, deletedMessages, options?.preserveShortTermMemory);

    const deletedIds = new Set(deletedMessages.map(message => message.id));
    _messagesCache = _messagesCache.filter(message => !deletedIds.has(message.id));
    syncDeletedResponseBatchMetadata(deletedMessages);
    dbDeleteMessagesByIds([...deletedIds]);

    // Recalculate the last message for the session to update the preview
    const lastMsg = getLastVisibleSessionMessage(sessionId);

    const sessions = loadChatSessions();
    const sessIdx = sessions.findIndex(s => s.id === sessionId);
    if (sessIdx !== -1) {
        if (lastMsg) {
            sessions[sessIdx].lastMessageId = lastMsg.id;
            sessions[sessIdx].lastMessagePreview = getChatMessagePreview(lastMsg);
            sessions[sessIdx].updatedAt = lastMsg.createdAt;
        } else {
            sessions[sessIdx].lastMessageId = undefined;
            sessions[sessIdx].lastMessagePreview = "";
        }
        saveChatSessions(sessions);
    }

    dispatchDeletedMessages(deletedMessages);
}

/** Delete a message and all messages after it in the same session. */
export function deleteChatMessagesFrom(messageId: string, options?: { preserveShortTermMemory?: boolean }) {
    const targetMsg = _messagesCache.find(m => m.id === messageId);
    if (!targetMsg) return;
    const sessionId = targetMsg.sessionId;

    const deletedMessages = expandToolExecutionDeleteSet(
        _messagesCache.filter(m => m.sessionId === sessionId && compareChatMessages(m, targetMsg) >= 0),
    );
    const targetSession = _sessionsCache.find(s => s.id === sessionId) ?? loadChatSessions().find(s => s.id === sessionId);
    preserveDeletedChatMessages(targetSession, deletedMessages, options?.preserveShortTermMemory);

    const deletedIds = deletedMessages.map(m => m.id);
    const deletedIdSet = new Set(deletedIds);

    _messagesCache = _messagesCache.filter(m => !deletedIdSet.has(m.id));
    syncDeletedResponseBatchMetadata(deletedMessages);
    dbDeleteMessagesByIds(deletedIds);

    const lastMsg = getLastVisibleSessionMessage(sessionId);

    const sessions = loadChatSessions();
    const sessIdx = sessions.findIndex(s => s.id === sessionId);
    if (sessIdx !== -1) {
        if (lastMsg) {
            sessions[sessIdx].lastMessageId = lastMsg.id;
            sessions[sessIdx].lastMessagePreview = getChatMessagePreview(lastMsg);
            sessions[sessIdx].updatedAt = lastMsg.createdAt;
        } else {
            sessions[sessIdx].lastMessageId = undefined;
            sessions[sessIdx].lastMessagePreview = "";
        }
        saveChatSessions(sessions);
    }

    dispatchDeletedMessages(deletedMessages);
}

export function deleteChatMessagesByIds(
    sessionId: string,
    messageIds: string[],
    options?: { preserveShortTermMemory?: boolean; onlyUnsummarized?: boolean },
): number {
    const targetIds = new Set(messageIds);
    if (targetIds.size === 0) return 0;

    const deletedMessages = expandToolExecutionDeleteSet(
        _messagesCache.filter(m => m.sessionId === sessionId && targetIds.has(m.id)),
    );
    const deletedIds = deletedMessages.map(m => m.id);
    if (deletedIds.length === 0) return 0;

    const targetSession = _sessionsCache.find(s => s.id === sessionId) ?? loadChatSessions().find(s => s.id === sessionId);
    preserveDeletedChatMessages(targetSession, deletedMessages, options?.preserveShortTermMemory, options?.onlyUnsummarized);

    const deletedIdSet = new Set(deletedIds);
    _messagesCache = _messagesCache.filter(m => m.sessionId !== sessionId || !deletedIdSet.has(m.id));
    syncDeletedResponseBatchMetadata(deletedMessages);
    dbDeleteMessagesByIds(deletedIds);
    reindexSessionMessageOrders(sessionId);

    const lastMsg = getLastVisibleSessionMessage(sessionId);
    const sessions = loadChatSessions();
    const sessIdx = sessions.findIndex(s => s.id === sessionId);
    if (sessIdx !== -1) {
        if (lastMsg) {
            sessions[sessIdx].lastMessageId = lastMsg.id;
            sessions[sessIdx].lastMessagePreview = getChatMessagePreview(lastMsg);
            sessions[sessIdx].updatedAt = lastMsg.createdAt;
        } else {
            sessions[sessIdx].lastMessageId = undefined;
            sessions[sessIdx].lastMessagePreview = "";
        }
        saveChatSessions(sessions);
    }

    dispatchDeletedMessages(deletedMessages);
    return deletedIds.length;
}

export function editChatMessage(messageId: string, newContent: string) {
    const msgIdx = _messagesCache.findIndex(m => m.id === messageId);
    if (msgIdx !== -1) {
        _messagesCache[msgIdx] = { ..._messagesCache[msgIdx], content: newContent };
        dbPutMessage(_messagesCache[msgIdx]);

        const sessionId = _messagesCache[msgIdx].sessionId;
        const lastMsg = getLastVisibleSessionMessage(sessionId);

        const sessions = loadChatSessions();
        const sessIdx = sessions.findIndex(s => s.id === sessionId);
        if (sessIdx !== -1 && lastMsg && sessions[sessIdx].lastMessageId === lastMsg.id) {
            sessions[sessIdx].lastMessagePreview = getChatMessagePreview(lastMsg);
            saveChatSessions(sessions);
        }
    }
}

export const CHAT_RETRACT_TIME_LIMIT_MS = 120_000;

export function canRetractChatMessage(
    msg: Pick<ChatMessage, "createdAt" | "isRetracted" | "role">,
    nowMs = Date.now(),
): { ok: boolean; reason?: "expired" | "already_retracted" } {
    if (msg.isRetracted) return { ok: false, reason: "already_retracted" };
    if (msg.role === "user" && loadChatAppSettings().retractTwoMinuteLimitEnabled !== false) {
        const createdMs = Date.parse(msg.createdAt);
        if (Number.isFinite(createdMs) && nowMs - createdMs > CHAT_RETRACT_TIME_LIMIT_MS) {
            return { ok: false, reason: "expired" };
        }
    }
    return { ok: true };
}

export function retractChatMessage(
    messageId: string,
    options?: { bypassTimeLimit?: boolean; retractedBy?: "user" | "assistant" },
): { ok: boolean; reason?: "not_found" | "expired" | "already_retracted" } {
    const msgIdx = _messagesCache.findIndex(m => m.id === messageId);
    if (msgIdx === -1) return { ok: false, reason: "not_found" };

    const target = _messagesCache[msgIdx];
    if (target.isRetracted) return { ok: false, reason: "already_retracted" };
    if (!options?.bypassTimeLimit) {
        const check = canRetractChatMessage(target);
        if (!check.ok) return { ok: false, reason: check.reason };
    }

    const retractedBy = options?.retractedBy ?? (target.role === "user" ? "user" : "assistant");
    const updated: ChatMessage = {
        ...target,
        isRetracted: true,
        mediaData: {
            ...(target.mediaData ?? {}),
            retractedBy,
            retractedAt: new Date().toISOString(),
        },
    };
    _messagesCache[msgIdx] = updated;
    dbPutMessage(updated);

    const sessionId = updated.sessionId;
    const lastMsg = getLastVisibleSessionMessage(sessionId);

    const sessions = loadChatSessions();
    const sessIdx = sessions.findIndex(s => s.id === sessionId);
    if (sessIdx !== -1 && lastMsg && sessions[sessIdx].lastMessageId === lastMsg.id) {
        sessions[sessIdx].lastMessagePreview = getChatMessagePreview(lastMsg);
        saveChatSessions(sessions);
    }

    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("chat-messages-updated", {
            detail: { sessionId, messageId },
        }));
    }
    return { ok: true };
}

/**
 * 将会话末尾连续未读的用户消息标记为已读（用于合法「已读不回」状态落盘）。
 */
export function markSessionUserMessagesRead(sessionId: string): number {
    const indices: number[] = [];
    for (let i = _messagesCache.length - 1; i >= 0; i -= 1) {
        const msg = _messagesCache[i];
        if (msg.sessionId !== sessionId) continue;
        if (
            msg.role === "tool"
            || msg.mediaType === "tool_call"
            || msg.mediaType === "tool_result"
            || msg.mediaType === "tool_notice"
            || msg.mediaData?.readOnlySilentStatus
        ) {
            continue;
        }
        if (msg.role === "assistant" && !msg.isRetracted) {
            break;
        }
        if (msg.role === "user") {
            if (msg.status === "sent" || msg.status === "sending") {
                indices.push(i);
            }
        }
    }
    if (indices.length === 0) return 0;

    const changed: ChatMessage[] = [];
    for (const idx of indices) {
        const next: ChatMessage = { ..._messagesCache[idx], status: "read" };
        _messagesCache[idx] = next;
        changed.push(next);
    }
    dbPutMessages(changed);

    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("chat-messages-updated", {
            detail: { sessionId },
        }));
    }
    return changed.length;
}

export function clearChatSessionMessages(sessionId: string, options?: { preserveShortTermMemory?: boolean }) {
    const deletedMessages = _messagesCache.filter(m => m.sessionId === sessionId);
    const targetSession = _sessionsCache.find(s => s.id === sessionId) ?? loadChatSessions().find(s => s.id === sessionId);
    preserveDeletedChatMessages(targetSession, deletedMessages, options?.preserveShortTermMemory);

    _messagesCache = _messagesCache.filter(m => m.sessionId !== sessionId);
    dbDeleteMessagesBySession(sessionId);

    // Update session to remove last message preview
    const sessions = loadChatSessions();
    const sessIdx = sessions.findIndex(s => s.id === sessionId);
    if (sessIdx !== -1) {
        sessions[sessIdx].lastMessageId = undefined;
        sessions[sessIdx].lastMessagePreview = "";
        saveChatSessions(sessions);
    }

    dispatchDeletedMessages(deletedMessages);
}

export type TrimMemoryPreserveMode = "unsummarized" | "all" | "none";

/**
 * 按条数清理较早的线上聊天消息，仅保留最近 keepCount 条。
 * - preserveMode: "unsummarized"（仅将未总结进长期记忆的留作短期记忆，避免记忆膨胀）、"all"（全部留存）、"none"（彻底删除）。
 */
export function trimChatSessionMessagesKeepRecent(
    sessionId: string,
    keepCount: number,
    options?: { preserveMode?: TrimMemoryPreserveMode },
): number {
    const safeKeep = Math.max(0, Math.floor(keepCount));
    const ordered = getSortedSessionMessages(sessionId);
    if (ordered.length <= safeKeep) return 0;

    const toDelete = safeKeep === 0 ? ordered : ordered.slice(0, ordered.length - safeKeep);
    const mode = options?.preserveMode ?? "unsummarized";
    return deleteChatMessagesByIds(sessionId, toDelete.map(m => m.id), {
        preserveShortTermMemory: mode !== "none",
        onlyUnsummarized: mode === "unsummarized",
    });
}

/**
 * 清理较早消息中的思维链（reasoningText），保留最近 keepRecentCount 条完整不变。
 * 正文、状态栏、内心独白与编辑回复原文全部完整保留。
 */
export function stripOlderChatReasoning(sessionId: string, keepRecentCount = 30): number {
    const safeKeep = Math.max(0, Math.floor(keepRecentCount));
    const ordered = getSortedSessionMessages(sessionId);
    const cutoff = Math.max(0, ordered.length - safeKeep);
    if (cutoff === 0) return 0;

    const cleaned: ChatMessage[] = [];
    for (let i = 0; i < cutoff; i++) {
        const msg = ordered[i];
        if (msg.reasoningText) {
            const next: ChatMessage = { ...msg };
            delete next.reasoningText;
            cleaned.push(next);
        }
    }
    if (cleaned.length === 0) return 0;

    const byId = new Map(cleaned.map(m => [m.id, m]));
    _messagesCache = _messagesCache.map(m => byId.get(m.id) || m);
    dbPutMessages(cleaned);
    return cleaned.length;
}

function dispatchDeletedMessages(messages: ChatMessage[]): void {
    if (typeof window === "undefined" || messages.length === 0) return;
    window.dispatchEvent(new CustomEvent(CHAT_MESSAGES_DELETED_EVENT, { detail: { messages } }));
    for (const message of messages) {
        emitChatPluginEvent("message.deleted", { id: message.id, sessionId: message.sessionId });
    }
}

export type ClearChatSessionToolHistoryResult = {
    deletedMessages: number;
    cleanedMessages: number;
};

function isToolHistoryMessage(msg: ChatMessage): boolean {
    return msg.role === "tool"
        || msg.mediaType === "tool_call"
        || msg.mediaType === "tool_result"
        || msg.mediaType === "tool_notice"
        || !!msg.nativeToolResult;
}

function hasNativeToolReplayMetadata(msg: ChatMessage): boolean {
    return msg.nativeToolCalls !== undefined
        || msg.nativeToolReasoning !== undefined
        || msg.nativeToolOpenRouterReasoningDetails !== undefined;
}

function hasVisibleMessagePayload(msg: ChatMessage): boolean {
    return !!msg.content.trim()
        || !!msg.mediaUrl
        || (!!msg.mediaType && msg.mediaType !== "tool_call" && msg.mediaType !== "tool_result" && msg.mediaType !== "tool_notice")
        || !!msg.statusPanel?.trim()
        || !!msg.innerMonologue?.trim()
        || !!msg.reasoningText?.trim()
        || !!msg.stateValues?.length;
}

export function clearChatSessionToolHistory(sessionId: string): ClearChatSessionToolHistoryResult {
    const sessionMessages = getSortedSessionMessages(sessionId);
    const deletedIds = new Set<string>();
    const cleanedMessages: ChatMessage[] = [];

    for (const msg of sessionMessages) {
        if (isToolHistoryMessage(msg)) {
            deletedIds.add(msg.id);
            continue;
        }

        if (!hasNativeToolReplayMetadata(msg)) continue;

        const cleaned: ChatMessage = { ...msg };
        delete cleaned.nativeToolCalls;
        delete cleaned.nativeToolReasoning;
        delete cleaned.nativeToolOpenRouterReasoningDetails;

        if (msg.role === "assistant" && !hasVisibleMessagePayload(cleaned)) {
            deletedIds.add(msg.id);
            continue;
        }

        cleanedMessages.push(cleaned);
    }

    if (deletedIds.size === 0 && cleanedMessages.length === 0) {
        return { deletedMessages: 0, cleanedMessages: 0 };
    }

    const cleanedById = new Map(cleanedMessages.map(msg => [msg.id, msg]));
    _messagesCache = _messagesCache
        .filter(msg => msg.sessionId !== sessionId || !deletedIds.has(msg.id))
        .map(msg => cleanedById.get(msg.id) || msg);

    if (deletedIds.size > 0) {
        syncDeletedResponseBatchMetadata(sessionMessages.filter(message => deletedIds.has(message.id)));
    }

    if (deletedIds.size > 0) dbDeleteMessagesByIds([...deletedIds]);
    if (cleanedMessages.length > 0) dbPutMessages(cleanedMessages);
    if (deletedIds.size > 0) reindexSessionMessageOrders(sessionId);

    const lastMsg = getLastVisibleSessionMessage(sessionId);
    const sessions = loadChatSessions();
    const sessIdx = sessions.findIndex(s => s.id === sessionId);
    if (sessIdx !== -1) {
        if (lastMsg) {
            sessions[sessIdx].lastMessageId = lastMsg.id;
            sessions[sessIdx].lastMessagePreview = getChatMessagePreview(lastMsg);
            sessions[sessIdx].updatedAt = lastMsg.createdAt;
        } else {
            sessions[sessIdx].lastMessageId = undefined;
            sessions[sessIdx].lastMessagePreview = "";
        }
        saveChatSessions(sessions);
    }

    return { deletedMessages: deletedIds.size, cleanedMessages: cleanedMessages.length };
}

// ── CRUD for App Settings ─────────────────────
export function loadChatAppSettings(): ChatAppSettings {
    if (typeof window === "undefined") return DEFAULT_CHAT_APP_SETTINGS;
    try {
        const raw = kvGet(SETTINGS_KEY);
        return raw ? { ...DEFAULT_CHAT_APP_SETTINGS, ...JSON.parse(raw) } : DEFAULT_CHAT_APP_SETTINGS;
    } catch {
        return DEFAULT_CHAT_APP_SETTINGS;
    }
}

export function saveChatAppSettings(settings: ChatAppSettings) {
    if (typeof window === "undefined") return;
    kvSet(SETTINGS_KEY, JSON.stringify(settings));
    window.dispatchEvent(new CustomEvent(CHAT_APP_SETTINGS_UPDATED_EVENT, { detail: settings }));
}

// --- Follow-up schedule persistence (supports multiple sessions) ---

const FOLLOW_UP_SCHEDULES_KEY = "ai_phone_followup_schedules_v1";
registerKvMigration(SETTINGS_KEY);
registerKvMigration(FOLLOW_UP_SCHEDULES_KEY);

export type FollowUpSchedule = {
    sessionId: string;
    fireAt: number;   // timestamp (ms) when next follow-up should fire
    count: number;     // how many follow-ups already sent
    delaySec?: number; // actual computed delay (for {{delay}} prompt template)
};

export function loadAllFollowUpSchedules(): FollowUpSchedule[] {
    if (typeof window === "undefined") return [];
    try {
        const raw = kvGet(FOLLOW_UP_SCHEDULES_KEY);
        return raw ? JSON.parse(raw) as FollowUpSchedule[] : [];
    } catch { return []; }
}

function saveAllFollowUpSchedules(schedules: FollowUpSchedule[]): void {
    if (typeof window === "undefined") return;
    kvSet(FOLLOW_UP_SCHEDULES_KEY, JSON.stringify(schedules));
}

export function saveFollowUpSchedule(schedule: FollowUpSchedule): void {
    const all = loadAllFollowUpSchedules();
    const idx = all.findIndex(s => s.sessionId === schedule.sessionId);
    if (idx >= 0) all[idx] = schedule; else all.push(schedule);
    saveAllFollowUpSchedules(all);
}

export function loadFollowUpSchedule(sessionId: string): FollowUpSchedule | null {
    return loadAllFollowUpSchedules().find(s => s.sessionId === sessionId) || null;
}

export function clearFollowUpSchedule(sessionId: string): void {
    saveAllFollowUpSchedules(loadAllFollowUpSchedules().filter(s => s.sessionId !== sessionId));
}

/** Update the mediaData.status of a message (for red packet / transfer interactions). */
export function updateMessageMediaStatus(messageId: string, newStatus: "pending" | "opened" | "received" | "declined" | "expired") {
    const idx = _messagesCache.findIndex(m => m.id === messageId);
    if (idx !== -1) {
        _messagesCache[idx] = { ..._messagesCache[idx], mediaData: { ..._messagesCache[idx].mediaData, status: newStatus } };
        dbPutMessage(_messagesCache[idx]);
    }
}

/** Update the full mediaData of a message (for group red packet claims, etc.). */
export function updateMessageMediaData(messageId: string, data: ChatMessage["mediaData"]) {
    const idx = _messagesCache.findIndex(m => m.id === messageId);
    if (idx !== -1) {
        _messagesCache[idx] = { ..._messagesCache[idx], mediaData: data };
        dbPutMessage(_messagesCache[idx]);
    }
}

/** 同步群聊消息流中对应群接龙/群投票卡片的 mediaData 快照，确保备份与重进一致 */
export function syncGroupActivityMessageSnapshot(
    sessionId: string,
    activityKind: "chain" | "poll",
    record: import("./group-activity").GroupChainRecord | import("./group-activity").GroupPollRecord,
): ChatMessage | null {
    const targetMediaType = activityKind === "chain" ? "group_chain" : "group_poll";
    for (let i = _messagesCache.length - 1; i >= 0; i -= 1) {
        const msg = _messagesCache[i];
        if (msg.sessionId !== sessionId || msg.mediaType !== targetMediaType) continue;
        const msgActId = msg.mediaData?.groupActivityId
            || (activityKind === "chain" ? msg.mediaData?.groupChain?.id : msg.mediaData?.groupPoll?.id);
        if (msgActId !== record.id) continue;
        const nextMediaData: ChatMessage["mediaData"] = {
            ...msg.mediaData,
            groupActivityId: record.id,
            label: record.title,
            ...(activityKind === "chain"
                ? { groupChain: record as import("./group-activity").GroupChainRecord }
                : { groupPoll: record as import("./group-activity").GroupPollRecord }),
        };
        const updated: ChatMessage = { ...msg, mediaData: nextMediaData };
        _messagesCache[i] = updated;
        dbPutMessage(updated);
        if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId } }));
        }
        return updated;
    }
    return null;
}

export function updateMessageMediaUrl(messageId: string, mediaUrl: string) {
    const idx = _messagesCache.findIndex(m => m.id === messageId);
    if (idx !== -1) {
        _messagesCache[idx] = { ..._messagesCache[idx], mediaUrl };
        dbPutMessage(_messagesCache[idx]);
    }
}

/**
 * 语音合成结果落库：优先走内存缓存（当前会话可见时同步生效）；缓存里没有
 * （合成期间用户已切走会话）就直接读库改库——合成一次的音频绝不能丢，
 * 丢了就是下一次白花钱的重新合成。
 */
export async function persistMessageVoiceAudio(
    messageId: string,
    mediaUrl: string,
    synthesizedFromText: string,
): Promise<void> {
    const idx = _messagesCache.findIndex(m => m.id === messageId);
    if (idx !== -1) {
        const next = {
            ..._messagesCache[idx],
            mediaUrl,
            mediaData: { ..._messagesCache[idx].mediaData, synthesizedFromText },
        };
        _messagesCache[idx] = next;
        dbPutMessage(next);
        return;
    }
    try {
        const stored = await chatDb.messages.get(messageId);
        if (stored) {
            await chatDb.messages.put({
                ...stored,
                mediaUrl,
                mediaData: { ...stored.mediaData, synthesizedFromText },
            });
        }
    } catch (err) {
        console.warn("[ChatDB] persist voice audio failed:", err);
    }
}

export function updateChatMessage(
    messageId: string,
    patch: Partial<Pick<ChatMessage, "content" | "mediaType" | "mediaUrl" | "mediaData">>,
): ChatMessage | null {
    const idx = _messagesCache.findIndex(m => m.id === messageId);
    if (idx === -1) return null;

    _messagesCache[idx] = { ..._messagesCache[idx], ...patch };
    const updated = _messagesCache[idx];
    dbPutMessage(updated);

    const sessions = loadChatSessions();
    const sessIdx = sessions.findIndex(s => s.id === updated.sessionId);
    if (sessIdx !== -1 && sessions[sessIdx].lastMessageId === updated.id) {
        sessions[sessIdx].lastMessagePreview = getChatMessagePreview(updated);
        sessions[sessIdx].updatedAt = updated.createdAt;
        saveChatSessions(sessions);
    }

    emitChatPluginEvent("message.updated", { id: messageId, patch });

    return updated;
}

function replacePhotoDirectiveDescription(
    text: string | undefined,
    oldDescription: string,
    nextDescription: string,
    nextUseReferenceImage?: boolean,
): string | undefined {
    const oldDesc = oldDescription.trim();
    const nextDesc = nextDescription.trim();
    // 原描述必须匹配到具体那一条照片标签才改：一条回复里可能有多张照片，
    // 放宽成"原描述为空也改"会把其它照片的描述一并覆盖。
    if (!text || !oldDesc || !nextDesc) return text;

    let changed = false;
    const withExplicitMode = text.replace(/\[照片[:：]\s*(使用参考图|不使用参考图)\s*[:：]\s*([^\]]+?)\]/g, (full, mode: string, desc: string) => {
        if (desc.trim() !== oldDesc) return full;
        const targetMode = nextUseReferenceImage !== undefined
            ? (nextUseReferenceImage ? "使用参考图" : "不使用参考图")
            : mode;
        if (targetMode === mode && desc.trim() === nextDesc) return full;
        changed = true;
        return `[照片:${targetMode}:${nextDesc}]`;
    });
    if (changed) return withExplicitMode;

    return text.replace(/\[照片[:：]\s*([^\]]+?)\]/g, (full, desc: string) => {
        if (desc.trim() !== oldDesc) return full;
        const targetMode = nextUseReferenceImage !== undefined
            ? (nextUseReferenceImage ? "使用参考图" : "不使用参考图")
            : undefined;
        const replacement = targetMode ? `[照片:${targetMode}:${nextDesc}]` : `[照片:${nextDesc}]`;
        if (replacement === full) return full;
        changed = true;
        return replacement;
    });
}

export function resolveBatchRawResponseText(msg: Pick<ChatMessage, "sessionId" | "responseBatchId" | "rawResponseText">): string | undefined {
    if (msg.rawResponseText) return msg.rawResponseText;
    if (!msg.responseBatchId) return undefined;
    for (const item of _messagesCache) {
        if (item.sessionId === msg.sessionId && item.responseBatchId === msg.responseBatchId && item.rawResponseText) {
            return item.rawResponseText;
        }
    }
    return undefined;
}

export function resolveRoundEditableResponseText(msg: Pick<ChatMessage, "sessionId" | "responseRoundId" | "editableResponseText">): string | undefined {
    if (msg.editableResponseText) return msg.editableResponseText;
    if (!msg.responseRoundId) return undefined;
    for (const item of _messagesCache) {
        if (item.sessionId === msg.sessionId && item.responseRoundId === msg.responseRoundId && item.editableResponseText) {
            return item.editableResponseText;
        }
    }
    return undefined;
}

export function syncChatGeneratedImagePromptText(
    messageId: string,
    oldDescription: string,
    nextDescription: string,
    nextUseReferenceImage?: boolean,
): ChatMessage[] {
    const target = _messagesCache.find(m => m.id === messageId);
    if (!target) return [];

    const changed = new Map<string, ChatMessage>();
    const currentRaw = resolveBatchRawResponseText(target);
    const currentEditable = resolveRoundEditableResponseText(target);
    const targetNextRaw = replacePhotoDirectiveDescription(currentRaw, oldDescription, nextDescription, nextUseReferenceImage);
    const targetNextEditable = replacePhotoDirectiveDescription(currentEditable, oldDescription, nextDescription, nextUseReferenceImage);

    if (currentRaw && targetNextRaw && targetNextRaw !== currentRaw && target.responseBatchId) {
        for (const msg of _messagesCache) {
            if (
                msg.sessionId === target.sessionId
                && msg.responseBatchId === target.responseBatchId
                && msg.rawResponseText !== undefined
            ) {
                changed.set(msg.id, { ...(changed.get(msg.id) || msg), rawResponseText: targetNextRaw });
            }
        }
    }

    if (currentEditable && targetNextEditable && targetNextEditable !== currentEditable && target.responseRoundId) {
        for (const msg of _messagesCache) {
            if (
                msg.sessionId === target.sessionId
                && msg.responseRoundId === target.responseRoundId
                && msg.editableResponseText !== undefined
            ) {
                changed.set(msg.id, { ...(changed.get(msg.id) || msg), editableResponseText: targetNextEditable });
            }
        }
    }

    if (changed.size === 0) return [];
    _messagesCache = _messagesCache.map(msg => changed.get(msg.id) || msg);
    const updatedMessages = [...changed.values()];
    dbPutMessages(updatedMessages);
    return updatedMessages;
}

/**
 * Replace a single message with multiple parsed parts (for rich media reprocessing).
 * Preserves the original timestamp and metadata; returns the new messages.
 */
export function replaceMessageWithParts(
    originalId: string,
    parts: { content: string; mediaType?: ChatMessage["mediaType"]; mediaData?: ChatMessage["mediaData"] }[],
): ChatMessage[] {
    const idx = _messagesCache.findIndex(m => m.id === originalId);
    if (idx === -1 || parts.length === 0) return [];

    const original = _messagesCache[idx];
    const baseOrder = getStableMessageOrder(original) ?? getNextMessageOrder(original.sessionId);

    // Remove original
    _messagesCache.splice(idx, 1);
    dbDeleteMessage(originalId);

    // Insert parsed parts at the same position, preserving timestamp
    const newMsgs: ChatMessage[] = [];
    for (let i = 0; i < parts.length; i++) {
        const newMsg: ChatMessage = {
            id: `${originalId}_p${i}`,
            sessionId: original.sessionId,
            role: original.role,
            content: parts[i].content,
            mediaType: parts[i].mediaType,
            origin: original.origin,
            mediaData: parts[i].mediaData,
            status: original.status,
            createdAt: original.createdAt,
            order: baseOrder + i * 0.001,
            responseBatchId: original.responseBatchId,
            rawResponseText: i === 0 ? original.rawResponseText : undefined,
            responseRoundId: original.responseRoundId,
            editableResponseText: i === 0 ? original.editableResponseText : undefined,
            statusPanel: i === 0 ? original.statusPanel : undefined,
            innerMonologue: i === 0 ? original.innerMonologue : undefined,
            reasoningText: i === 0 ? original.reasoningText : undefined,
            stateValues: i === 0 ? original.stateValues : undefined,
            freshStateValues: i === 0 ? original.freshStateValues : undefined,
            followUpIndex: original.followUpIndex,
            senderCharacterId: original.senderCharacterId,
            senderName: original.senderName,
        };
        _messagesCache.splice(idx + i, 0, newMsg);
        dbPutMessage(newMsg);
        newMsgs.push(newMsg);
    }

    reindexSessionMessageOrders(original.sessionId);
    const newIds = new Set(newMsgs.map(msg => msg.id));
    return getSortedSessionMessages(original.sessionId).filter(msg => newIds.has(msg.id));
}

export function replaceResponseBatchWithParts(
    sessionId: string,
    responseBatchId: string,
    rawResponseText: string,
    parts: { content: string; mediaType?: ChatMessage["mediaType"]; mediaData?: ChatMessage["mediaData"] }[],
    options?: {
        statusPanel?: string;
        statusRegionMode?: "custom";
        innerMonologue?: string;
        reasoningText?: string;
        stateValues?: StateValue[];
        freshStateValues?: StateValue[];
        /** 面板挂在第几条（缺省第 0 条；调用方跳过拍一拍/通话留痕这类不显示面板的消息） */
        metaPartIndex?: number;
        toolCallContent?: string;
    },
): ChatMessage[] {
    if (parts.length === 0) return [];

    const batchMessages = _loadAllMessages()
        .filter(m => m.sessionId === sessionId && m.responseBatchId === responseBatchId)
        .sort(compareChatMessages);
    if (batchMessages.length === 0) return [];

    const firstMessage = batchMessages[0];
    const roundEditableText = batchMessages.find(m => m.editableResponseText !== undefined)?.editableResponseText;
    const baseOrder = getStableMessageOrder(firstMessage) ?? getNextMessageOrder(sessionId);
    const insertIdx = _messagesCache.findIndex(m => m.id === firstMessage.id);
    if (insertIdx === -1) return [];

    const deletedIds = batchMessages.map(m => m.id);
    _messagesCache = _messagesCache.filter(m => !deletedIds.includes(m.id));
    dbDeleteMessagesByIds(deletedIds);

    const baseTime = new Date(firstMessage.createdAt).getTime();
    const visibleMessages: ChatMessage[] = parts.map((part, index) => ({
        id: createMessageId(),
        sessionId,
        role: firstMessage.role,
        content: part.content,
        mediaType: part.mediaType,
        origin: firstMessage.origin,
        mediaData: part.mediaData,
        status: firstMessage.status,
        createdAt: new Date(baseTime + index).toISOString(),
        order: baseOrder + index * 0.001,
        responseBatchId,
        rawResponseText: index === 0 ? rawResponseText : undefined,
        responseRoundId: firstMessage.responseRoundId,
        editableResponseText: index === 0 ? roundEditableText : undefined,
        // 云消息身份必须跟着走：丢了它，微信云同步下一轮会把原文当成「还没导入过」
        // 再导一遍，编辑后的版本和原文并存（编辑一次多一条）。
        cloudSync: firstMessage.cloudSync,
        statusPanel: index === (options?.metaPartIndex ?? 0) ? options?.statusPanel : undefined,
        statusRegionMode: index === (options?.metaPartIndex ?? 0) && options?.statusPanel ? options?.statusRegionMode : undefined,
        innerMonologue: index === (options?.metaPartIndex ?? 0) ? options?.innerMonologue : undefined,
        reasoningText: index === (options?.metaPartIndex ?? 0) ? options?.reasoningText : undefined,
        stateValues: index === (options?.metaPartIndex ?? 0) ? options?.stateValues : undefined,
        freshStateValues: index === (options?.metaPartIndex ?? 0) ? options?.freshStateValues : undefined,
        followUpIndex: firstMessage.followUpIndex,
        senderCharacterId: firstMessage.senderCharacterId,
        senderName: firstMessage.senderName,
    }));
    const toolCallContent = options?.toolCallContent?.trim();
    const toolCallMessage: ChatMessage | undefined = toolCallContent
        ? {
            id: createMessageId(),
            sessionId,
            role: "assistant",
            content: toolCallContent,
            mediaType: "tool_call",
            status: firstMessage.status,
            createdAt: new Date(baseTime + parts.length).toISOString(),
            order: baseOrder + parts.length * 0.001,
            responseBatchId,
            responseRoundId: firstMessage.responseRoundId,
            cloudSync: firstMessage.cloudSync,
            followUpIndex: firstMessage.followUpIndex,
            senderCharacterId: firstMessage.senderCharacterId,
            senderName: firstMessage.senderName,
        }
        : undefined;
    const newMessages = toolCallMessage ? [...visibleMessages, toolCallMessage] : visibleMessages;

    _messagesCache.splice(insertIdx, 0, ...newMessages);
    dbPutMessages(newMessages);
    reindexSessionMessageOrders(sessionId);

    const lastMsg = getLastVisibleSessionMessage(sessionId);
    const sessions = loadChatSessions();
    const sessIdx = sessions.findIndex(s => s.id === sessionId);
    if (sessIdx !== -1) {
        if (lastMsg) {
            sessions[sessIdx].lastMessageId = lastMsg.id;
            sessions[sessIdx].lastMessagePreview = getChatMessagePreview(lastMsg);
            sessions[sessIdx].updatedAt = lastMsg.createdAt;
        } else {
            sessions[sessIdx].lastMessageId = undefined;
            sessions[sessIdx].lastMessagePreview = "";
        }
        saveChatSessions(sessions);
    }

    dispatchResponseBatchReplaced(sessionId, newMessages, rawResponseText);
    return newMessages;
}

/**
 * 整批回复被编辑重建：这里不能走 CHAT_MESSAGE_PUSHED / CHAT_MESSAGES_DELETED
 * （前者会被当成新消息新建云端对象，后者会把云端原件删掉），所以单独发一个事件，
 * 由云同步侧「就地覆盖同一条云消息」。
 */
function dispatchResponseBatchReplaced(sessionId: string, messages: ChatMessage[], rawResponseText: string): void {
    if (typeof window === "undefined" || messages.length === 0) return;
    window.dispatchEvent(new CustomEvent(CHAT_RESPONSE_BATCH_REPLACED_EVENT, {
        detail: { sessionId, messages, rawResponseText },
    }));
}

export function replaceGroupResponseRound(
    sessionId: string,
    responseRoundId: string,
    editableResponseText: string,
    messages: Array<{
        content: string;
        mediaType?: ChatMessage["mediaType"];
        mediaData?: ChatMessage["mediaData"];
        rawResponseText?: string;
        responseBatchId?: string;
        statusPanel?: string;
        statusRegionMode?: "custom";
        innerMonologue?: string;
        reasoningText?: string;
        stateValues?: StateValue[];
        freshStateValues?: StateValue[];
        senderCharacterId?: string;
        senderName?: string;
    }>,
): ChatMessage[] {
    if (messages.length === 0) return [];

    const roundMessages = _loadAllMessages()
        .filter(m => m.sessionId === sessionId && m.responseRoundId === responseRoundId)
        .sort(compareChatMessages);
    if (roundMessages.length === 0) return [];

    const firstMessage = roundMessages[0];
    const baseOrder = getStableMessageOrder(firstMessage) ?? getNextMessageOrder(sessionId);
    const insertIdx = _messagesCache.findIndex(m => m.id === firstMessage.id);
    if (insertIdx === -1) return [];

    const deletedIds = roundMessages.map(m => m.id);
    _messagesCache = _messagesCache.filter(m => !deletedIds.includes(m.id));
    dbDeleteMessagesByIds(deletedIds);

    const baseTime = new Date(firstMessage.createdAt).getTime();
    const seenBatches = new Set<string>();
    const newMessages: ChatMessage[] = messages.map((msg, index) => {
        const isFirstInBatch = msg.responseBatchId ? !seenBatches.has(msg.responseBatchId) : true;
        if (msg.responseBatchId) seenBatches.add(msg.responseBatchId);
        return {
            id: createMessageId(),
            sessionId,
            role: firstMessage.role,
            content: msg.content,
            mediaType: msg.mediaType,
            origin: firstMessage.origin,
            mediaData: msg.mediaData,
            status: firstMessage.status,
            createdAt: new Date(baseTime + index).toISOString(),
            order: baseOrder + index * 0.001,
            responseBatchId: msg.responseBatchId,
            rawResponseText: isFirstInBatch ? msg.rawResponseText : undefined,
            responseRoundId,
            editableResponseText: index === 0 ? editableResponseText : undefined,
            cloudSync: firstMessage.cloudSync,
            statusPanel: msg.statusPanel,
            statusRegionMode: msg.statusRegionMode,
            innerMonologue: msg.innerMonologue,
            reasoningText: msg.reasoningText,
            stateValues: msg.stateValues,
            freshStateValues: msg.freshStateValues,
            followUpIndex: firstMessage.followUpIndex,
            senderCharacterId: msg.senderCharacterId,
            senderName: msg.senderName,
        };
    });

    _messagesCache.splice(insertIdx, 0, ...newMessages);
    dbPutMessages(newMessages);
    reindexSessionMessageOrders(sessionId);

    const lastMsg = getLastVisibleSessionMessage(sessionId);
    const sessions = loadChatSessions();
    const sessIdx = sessions.findIndex(s => s.id === sessionId);
    if (sessIdx !== -1) {
        if (lastMsg) {
            sessions[sessIdx].lastMessageId = lastMsg.id;
            sessions[sessIdx].lastMessagePreview = getChatMessagePreview(lastMsg);
            sessions[sessIdx].updatedAt = lastMsg.createdAt;
        } else {
            sessions[sessIdx].lastMessageId = undefined;
            sessions[sessIdx].lastMessagePreview = "";
        }
        saveChatSessions(sessions);
    }

    return newMessages;
}

/** Scan messages in reverse to find the most recent stateValues. */
export function getLatestStateValues(sessionId: string): StateValue[] {
    const msgs = loadChatMessages(sessionId);
    for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].stateValues && msgs[i].stateValues!.length > 0) {
            return msgs[i].stateValues!;
        }
    }
    return [];
}

function getStateOwnerCharacterId(
    msg: Pick<ChatMessage, "sessionId" | "senderCharacterId" | "stateValues">,
    sessionsById: Map<string, ChatSession>,
): string | null {
    if (!msg.stateValues || msg.stateValues.length === 0) return null;
    if (msg.senderCharacterId) return msg.senderCharacterId;

    const session = sessionsById.get(msg.sessionId);
    if (!session || session.isGroup) return null;
    return session.contactId || null;
}

function isBeforeStateCutoff(
    msg: Pick<ChatMessage, "createdAt" | "id">,
    before?: Pick<ChatMessage, "createdAt" | "id">,
): boolean {
    if (!before) return true;
    const msgTime = getMessageTimeValue(msg);
    const beforeTime = getMessageTimeValue(before);
    if (msgTime !== beforeTime) return msgTime < beforeTime;
    return msg.id < before.id;
}

/**
 * 单次线性扫描获取多个角色的最新 stateValues（群聊专用），
 * 避免 N 个角色循环调用 getLatestCharacterStateValues 对全库消息做 N 次 filter + sort。
 */
export function getLatestCharacterStateValuesBatch(
    characterIds: string[],
    options?: { before?: Pick<ChatMessage, "createdAt" | "id"> },
): Map<string, StateValue[]> {
    const result = new Map<string, StateValue[]>();
    const targetIds = new Set(characterIds.filter(Boolean));
    if (targetIds.size === 0) return result;
    for (const id of targetIds) result.set(id, []);

    const sessionsById = new Map(loadChatSessions().map(session => [session.id, session]));
    const bestByChar = new Map<string, { time: number; id: string; values: StateValue[] }>();
    const allMessages = _loadAllMessages();
    for (let i = 0; i < allMessages.length; i += 1) {
        const msg = allMessages[i];
        if (!msg.stateValues || msg.stateValues.length === 0) continue;
        if (!isBeforeStateCutoff(msg, options?.before)) continue;
        const ownerId = getStateOwnerCharacterId(msg, sessionsById);
        if (!ownerId || !targetIds.has(ownerId)) continue;
        const msgTime = getMessageTimeValue(msg);
        const current = bestByChar.get(ownerId);
        if (
            !current
            || msgTime > current.time
            || (msgTime === current.time && msg.id.localeCompare(current.id) > 0)
        ) {
            bestByChar.set(ownerId, { time: msgTime, id: msg.id, values: msg.stateValues });
        }
    }

    for (const [charId, best] of bestByChar) {
        result.set(charId, best.values);
    }
    return result;
}

/** Scan all direct and group chat messages for a character's latest stateValues. */
export function getLatestCharacterStateValues(
    characterId: string,
    options?: { before?: Pick<ChatMessage, "createdAt" | "id"> },
): StateValue[] {
    if (!characterId) return [];
    return getLatestCharacterStateValuesBatch([characterId], options).get(characterId) || [];
}
