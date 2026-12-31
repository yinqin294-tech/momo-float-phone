// lib/moments-types.ts
// Type definitions for the Moments (朋友圈) feature.

export type MomentPost = {
    id: string;                     // "moment_timestamp_random"
    authorType: "user" | "character";
    authorId: string;               // characterId or "user"
    /** 发布时使用的用户身份；旧数据缺省时在所有身份筛选中保留可见。 */
    userIdentityId?: string;
    /** 用户通过聊天小号发布时记录小号作用域；缺省表示主号。 */
    chatAccountId?: string;
    content: string;
    photoUrl?: string;              // user-uploaded base64 image
    photoDescription?: string;      // AI-generated photo description (for placeholder rendering)
    photoUseReferenceImage?: boolean; // AI-generated photo should use character reference image
    /** The generation request should use the reference for the on-screen user. */
    photoUseUserReferenceImage?: boolean;
    photoGenerationStatus?: "pending" | "failed" | "generated";
    photoGenerationPrompt?: string;
    photoNoPeople?: boolean;
    photoGenerationUsedReference?: boolean;
    photoGenerationError?: string;
    photoCompressedAt?: string;
    photoCleanedAt?: string;
    visibility: string[];           // characterId[] of who can see this post
    location?: string;              // 用户添加的地点
    likes: MomentLike[];
    createdAt: string;              // ISO date string
};

export type MomentLike = {
    authorType: "user" | "character" | "npc";
    authorId: string;
    authorName?: string;            // display name for NPC (no characterId)
    /** 用户点赞时记录所属主用户身份 ID；旧数据缺省时归属旧默认用户。 */
    userIdentityId?: string;
    chatAccountId?: string;
    createdAt: string;
};

export type MomentComment = {
    id: string;                     // "mc_timestamp_random"
    postId: string;
    authorType: "user" | "character" | "npc";
    authorId: string;
    authorName?: string;            // display name for NPC (no characterId)
    /** 用户评论时记录所属主用户身份 ID；旧数据缺省时归属旧默认用户。 */
    userIdentityId?: string;
    chatAccountId?: string;
    content: string;
    replyToCommentId?: string;
    replyToAuthorId?: string;       // stored for display convenience ("回复 XXX")
    replyToAuthorType?: "user" | "character" | "npc";
    replyToAuthorName?: string;     // display name of the replied-to author (for NPC)
    createdAt: string;
};

export type AIMomentSchedule = {
    characterId: string;
    lastPostTime: number;           // timestamp ms
    nextPostAfter: number;          // timestamp ms (randomized interval)
};

export type PendingReaction = {
    id: string;
    type: "npc_reaction" | "ai_comment" | "character_reply" | "npc_reply";
    postId: string;
    characterId: string;
    fireAt: number;                   // 触发时间戳 ms
    triggeringCommentIds?: string[];   // character_reply 专用
    targetNpcName?: string;            // npc_reply 专用
};
