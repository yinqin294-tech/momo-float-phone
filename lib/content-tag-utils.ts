import type { Prompt } from "./settings-types";
import { CONTENT_APP_LABELS } from "./settings-types";
import {
    CHECKPHONE_TAG_PROFILES,
    getCheckPhonePromptSecondaryTagLabel,
} from "./checkphone-config";

const EXTRA_TAG_LABELS: Record<string, string> = {
    adventure: "冒险",
    add_friend: "加好友",
    dwelling: "栖所",
    offline: "线下",
    followup: "追发",
    timed_wake: "稍后主动联系",
    period_care: "经期关心",
    text: "文字",
    voice: "语音",
    video: "视频",
    post: "发帖",
    generate: "生成",
    comment: "评论",
    reply: "回复",
    npc: "NPC互动",
    npc_reply: "NPC回复",
    layout: "布局",
    full: "完整",
    items: "物品",
    entries: "日记生成",
    explore: "探索",
    annotate: "标注",
    discuss: "讨论",
    novel_discover: "同人站·刷书单",
    novel_outline: "同人站·开书大纲",
    novel_chapter: "同人站·章节连载",
    novel_comment_reply: "同人站·评论互动",
    activity: "角色浏览互动",
    reaction: "用户笔记反应",
    mention: "@提及回复",
    xhs_profile_init: "账号初始化与马甲",
    xhs_dm_v2: "私信互动",
    xhs_cross_user_dm: "跨用户私信代回",
    xhs_fan_group: "粉丝群互动",
    xhs_live: "直播通用",
    xhs_live_dropin: "直播空降",
    xhs_live_host: "直播主播互动",
    xhs_live_mic: "直播连麦",
    xhs_live_pk: "直播PK推演",
    xhs_live_plaza: "直播广场",
    xhs_live_danmaku: "直播弹幕导演",
    xhs_live_persona: "NPC主播人设",
    xhs_live_watch_decision: "开播观看决策",
    video_script_gen: "视频分镜生成",
    worldview_gen: "世界观生成",
    hot_trends: "实时热搜",
    trend_topic: "热搜话题讨论",
    npc_profile_init: "NPC主页生成",
    npc_dm_v2: "NPC私信回复",
    fan_group_npc: "粉丝群路人",
    npc_feed: "NPC信息流",
    npc_user_post: "NPC笔记互动",
    npc_comment_reply: "NPC评论回复",
    npc_more_comments: "NPC更多评论",
    npc_dm_reply: "NPC旧版私信",
    manifest: "清单",
    notes: "笔记",
    notewall: "便签墙",
    notewall_reply: "便签墙回复",
    interview_magazine: "访谈",
    cocreate: "共创",
    action: "动作",
    tool: "工具",
    host: "主持人",
    answer: "角色回答",
    article: "成刊",
    archive: "结束章节",
    write: "正文创作",
    weekly: "周计划生成",
    rolling: "滚动日程",
    world_finance: "世界事件与金融",
    sudden_event: "突发事件",
    facing: "面对面",
    world_encounter: "世界相遇",
    mail: "邮箱",
    blacklist_reachout: "拉黑挽回",
    proxy_reply: "代回与NPC回信",
};

export type TagProfile = {
    id: string;
    label: string;
    tags: string[];
};

export type TagMinorProfile = TagProfile;

export type TagGroupProfile = {
    id: string;
    label: string;
    tags: string[];
    minors: TagMinorProfile[];
};

const commonMinor = (majorId: string, tags: string[]): TagMinorProfile => ({
    id: `${majorId}_common`,
    label: "通用",
    tags,
});

const profile = (majorId: string, minorId: string, minorLabel: string, tags: string[]): TagMinorProfile => ({
    id: `${majorId}_${minorId}`,
    label: minorLabel,
    tags,
});

export const CONTENT_SCOPE_TAG_GROUPS: TagGroupProfile[] = [
    {
        id: "universal",
        label: "通用",
        tags: [],
        minors: [{ id: "universal_common", label: "通用", tags: [] }],
    },
    {
        id: "chat",
        label: "聊天",
        tags: ["chat"],
        minors: [
            commonMinor("chat", ["chat"]),
            profile("chat", "text", "文字", ["chat", "text"]),
            profile("chat", "voice", "语音", ["chat", "voice"]),
            profile("chat", "video", "视频", ["chat", "video"]),
            profile("chat", "offline", "线下", ["chat", "offline"]),
            profile("chat", "followup", "追发", ["chat", "followup"]),
            profile("chat", "timed_wake", "稍后主动联系", ["chat", "timed_wake"]),
            profile("chat", "period_care", "经期关心", ["chat", "period_care"]),
        ],
    },
    {
        id: "moments",
        label: "朋友圈",
        tags: ["moments"],
        minors: [
            commonMinor("moments", ["moments"]),
            profile("moments", "post", "发帖", ["moments", "post"]),
            profile("moments", "comment", "评论", ["moments", "comment"]),
            profile("moments", "reply", "回复", ["moments", "reply"]),
            profile("moments", "npc", "NPC互动", ["moments", "npc"]),
            profile("moments", "npc_reply", "NPC回复", ["moments", "npc_reply"]),
        ],
    },
    {
        id: "group_chat",
        label: "群聊",
        tags: ["group_chat"],
        minors: [
            commonMinor("group_chat", ["group_chat"]),
            profile("group_chat", "text", "文字", ["group_chat", "text"]),
            profile("group_chat", "offline", "线下", ["group_chat", "offline"]),
            profile("group_chat", "xhs_fan_group", "粉丝群互动（接龙/投票）", ["group_chat", "xhs_fan_group"]),
        ],
    },
    {
        id: "diary",
        label: "手记",
        tags: ["diary"],
        minors: [
            commonMinor("diary", ["diary"]),
            profile("diary", "entries", "日记生成", ["diary", "entries"]),
            profile("diary", "notewall", "便签墙生成", ["diary", "notewall"]),
            profile("diary", "notewall_reply", "便签墙回复", ["diary", "notewall_reply"]),
        ],
    },
    {
        id: "xiaohongshu",
        label: "小红书",
        tags: ["xiaohongshu"],
        minors: [
            commonMinor("xiaohongshu", ["xiaohongshu"]),
            profile("xiaohongshu", "activity", "角色浏览互动", ["xiaohongshu", "activity"]),
            profile("xiaohongshu", "reaction", "用户笔记反应", ["xiaohongshu", "reaction"]),
            profile("xiaohongshu", "comment", "评论回复", ["xiaohongshu", "comment"]),
            profile("xiaohongshu", "mention", "@提及回复", ["xiaohongshu", "mention"]),
            profile("xiaohongshu", "xhs_profile_init", "账号初始化与马甲", ["xiaohongshu", "xhs_profile_init"]),
            profile("xiaohongshu", "xhs_dm_v2", "私信互动", ["xiaohongshu", "xhs_dm_v2"]),
            profile("xiaohongshu", "xhs_cross_user_dm", "跨用户私信代回", ["xiaohongshu", "xhs_dm_v2", "xhs_cross_user_dm"]),
            profile("xiaohongshu", "xhs_fan_group", "粉丝群互动", ["xiaohongshu", "xhs_fan_group"]),
            profile("xiaohongshu", "xhs_live", "直播通用", ["xiaohongshu", "xhs_live"]),
            profile("xiaohongshu", "xhs_live_interaction", "直播互动（空降/主播/连麦）", ["xiaohongshu", "xhs_live_dropin", "xhs_live_host", "xhs_live_mic"]),
            profile("xiaohongshu", "xhs_live_dropin", "直播空降", ["xiaohongshu", "xhs_live_dropin"]),
            profile("xiaohongshu", "xhs_live_host", "直播主播互动", ["xiaohongshu", "xhs_live_host"]),
            profile("xiaohongshu", "xhs_live_mic", "直播连麦", ["xiaohongshu", "xhs_live_mic"]),
            profile("xiaohongshu", "xhs_live_pk", "直播PK推演", ["xiaohongshu", "xhs_live_pk"]),
            profile("xiaohongshu", "xhs_live_plaza", "直播广场", ["xiaohongshu", "xhs_live_plaza"]),
            profile("xiaohongshu", "xhs_live_danmaku", "直播弹幕导演", ["xiaohongshu", "xhs_live_danmaku"]),
            profile("xiaohongshu", "xhs_live_persona", "NPC主播人设", ["xiaohongshu", "xhs_live_persona"]),
            profile("xiaohongshu", "xhs_live_watch_decision", "开播观看决策", ["xiaohongshu", "xhs_live_watch_decision"]),
            profile("xiaohongshu", "xhs_live_watch_bundle", "开播意愿与观看决策", ["xiaohongshu", "xhs_live", "xhs_profile_init", "xhs_live_watch_decision"]),
            profile("xiaohongshu", "video_script_gen", "视频分镜生成", ["xiaohongshu", "video_script_gen"]),
            profile("xiaohongshu", "worldview_gen", "世界观生成", ["xiaohongshu", "worldview_gen"]),
            profile("xiaohongshu", "hot_trends", "实时热搜", ["xiaohongshu", "hot_trends"]),
            profile("xiaohongshu", "trend_topic", "热搜话题讨论", ["xiaohongshu", "trend_topic"]),
            profile("xiaohongshu", "npc_profile_init", "NPC主页生成", ["xiaohongshu", "npc_profile_init"]),
            profile("xiaohongshu", "npc_feed", "NPC信息流", ["xiaohongshu", "npc_feed"]),
            profile("xiaohongshu", "npc_user_post", "NPC笔记互动", ["xiaohongshu", "npc_user_post"]),
            profile("xiaohongshu", "npc_comment_reply", "NPC评论回复", ["xiaohongshu", "npc_comment_reply"]),
            profile("xiaohongshu", "npc_more_comments", "NPC更多评论", ["xiaohongshu", "npc_more_comments"]),
            profile("xiaohongshu", "npc_dm_v2", "NPC私信回复", ["xiaohongshu", "npc_dm_v2"]),
            profile("xiaohongshu", "fan_group_npc", "粉丝群路人", ["xiaohongshu", "fan_group_npc"]),
        ],
    },
    { id: "story", label: "剧情", tags: ["story"], minors: [commonMinor("story", ["story"])] },
    { id: "vn", label: "漫卷", tags: ["vn"], minors: [commonMinor("vn", ["vn"])] },
    {
        id: "facing",
        label: "面对面",
        tags: ["facing"],
        minors: [
            commonMinor("facing", ["facing"]),
            profile("facing", "world_encounter", "世界相遇", ["facing", "world_encounter"]),
        ],
    },
    {
        id: "calendar",
        label: "日历",
        tags: ["calendar"],
        minors: [
            commonMinor("calendar", ["calendar"]),
            profile("calendar", "weekly", "周计划生成", ["calendar", "weekly"]),
            profile("calendar", "rolling", "滚动日程", ["calendar", "rolling"]),
            profile("calendar", "world_finance", "世界事件与金融", ["calendar", "world_finance"]),
            profile("calendar", "sudden_event", "突发事件", ["calendar", "sudden_event"]),
        ],
    },
    { id: "adventure", label: "冒险", tags: ["adventure"], minors: [commonMinor("adventure", ["adventure"])] },
    { id: "game", label: "游戏", tags: ["game"], minors: [commonMinor("game", ["game"])] },
    { id: "add_friend", label: "加好友", tags: ["add_friend"], minors: [commonMinor("add_friend", ["add_friend"])] },
    {
        id: "checkphone",
        label: "查手机",
        tags: ["checkphone"],
        minors: CHECKPHONE_TAG_PROFILES.map((item) => ({
            id: item.id,
            label: item.tags.length > 1 ? resolveContentTagLabel(item.tags[1]) : "通用",
            tags: item.tags,
        })),
    },
    {
        id: "dwelling",
        label: "栖所",
        tags: ["dwelling"],
        minors: [
            commonMinor("dwelling", ["dwelling"]),
            profile("dwelling", "full", "完整布局", ["dwelling", "full"]),
            profile("dwelling", "items", "物品布局", ["dwelling", "items"]),
            profile("dwelling", "explore", "探索", ["dwelling", "explore"]),
        ],
    },
    {
        id: "reading",
        label: "阅读",
        tags: ["reading"],
        minors: [
            commonMinor("reading", ["reading"]),
            profile("reading", "annotate", "标注", ["reading", "annotate"]),
            profile("reading", "discuss", "讨论", ["reading", "discuss"]),
            profile("reading", "novel_discover", "同人站·刷书单", ["reading", "novel_discover"]),
            profile("reading", "novel_outline", "同人站·开书大纲", ["reading", "novel_outline"]),
            profile("reading", "novel_chapter", "同人站·章节连载", ["reading", "novel_chapter"]),
            profile("reading", "novel_comment_reply", "同人站·评论互动", ["reading", "novel_comment_reply"]),
        ],
    },
    {
        id: "interview_magazine",
        label: "访谈",
        tags: ["interview_magazine"],
        minors: [
            commonMinor("interview_magazine", ["interview_magazine"]),
            profile("interview_magazine", "answer", "角色回答", ["interview_magazine", "answer"]),
            profile("interview_magazine", "article", "成刊", ["interview_magazine", "article"]),
        ],
    },
    {
        id: "cocreate",
        label: "共创",
        tags: ["cocreate"],
        minors: [
            commonMinor("cocreate", ["cocreate"]),
            profile("cocreate", "write", "正文创作", ["cocreate", "write"]),
            profile("cocreate", "discuss", "讨论", ["cocreate", "discuss"]),
            profile("cocreate", "action", "可执行动作", ["cocreate", "action"]),
        ],
    },
    {
        id: "mail",
        label: "邮箱",
        tags: ["mail"],
        minors: [
            commonMinor("mail", ["mail"]),
            profile("mail", "reply", "邮件回复", ["mail", "reply"]),
            profile("mail", "blacklist_reachout", "拉黑挽回", ["mail", "blacklist_reachout"]),
            profile("mail", "proxy_reply", "代回与NPC回信", ["mail", "proxy_reply"]),
        ],
    },
];

export const CONTENT_SCOPE_TAG_PROFILES: TagProfile[] = [
    ...CONTENT_SCOPE_TAG_GROUPS.flatMap((group) => group.minors.map((minor) => ({
        id: minor.id,
        label: minor.tags.length === 0 ? "通用（所有功能）" : `${group.label}${minor.tags.length > 1 ? ` · ${minor.label}` : ""}`,
        tags: minor.tags,
    }))),
];

const LEGACY_TAG_MIGRATIONS = new Map<string, string[]>([
    [JSON.stringify(["chat", "chat-text"]), ["chat", "text"]],
    [JSON.stringify(["chat", "chat-voice"]), ["chat", "voice"]],
    [JSON.stringify(["chat", "chat-video"]), ["chat", "video"]],
    [JSON.stringify(["moments_npc"]), ["moments", "npc"]],
    [JSON.stringify(["朋友圈", "NPC回复"]), ["moments", "npc_reply"]],
    [JSON.stringify(["diary", "entries_generate"]), ["diary", "entries"]],
    [JSON.stringify(["diary", "notewall_generate"]), ["diary", "notewall"]],
    [JSON.stringify(["xiaohongshu", "character_activity"]), ["xiaohongshu", "activity"]],
    [JSON.stringify(["xiaohongshu", "user_post_reaction"]), ["xiaohongshu", "reaction"]],
    [JSON.stringify(["xiaohongshu", "comment_reply"]), ["xiaohongshu", "comment"]],
    [JSON.stringify(["xiaohongshu", "mention_reply"]), ["xiaohongshu", "mention"]],
    [JSON.stringify(["dwelling", "layout_full"]), ["dwelling", "full"]],
    [JSON.stringify(["dwelling", "layout_items"]), ["dwelling", "items"]],
    [JSON.stringify(["interview_magazine", "character_answer"]), ["interview_magazine", "answer"]],
]);

export function normalizePromptScopeTags(tags: unknown): string[] | undefined {
    const normalized = normalizeTags(tags);
    if (!normalized) return undefined;
    const migrated = LEGACY_TAG_MIGRATIONS.get(JSON.stringify(normalized));
    return migrated ? [...migrated] : normalized;
}

export function normalizeTags(tags: unknown): string[] | undefined {
    if (!Array.isArray(tags)) return undefined;
    const normalized = Array.from(
        new Set(
            tags
                .map((tag) => String(tag).trim())
                .filter(Boolean),
        ),
    );
    return normalized.length > 0 ? normalized : undefined;
}

export function areTagsEqual(a: string[], b: string[]): boolean {
    return a.length === b.length && a.every((tag, index) => tag === b[index]);
}

export function resolveContentTagLabel(tag: string): string {
    return EXTRA_TAG_LABELS[tag]
        ?? getCheckPhonePromptSecondaryTagLabel(tag)
        ?? CONTENT_APP_LABELS[tag as keyof typeof CONTENT_APP_LABELS]
        ?? tag;
}

export function getPromptTags(prompt: Pick<Prompt, "tags" | "featureTag" | "followUpOnly">): string[] {
    const normalizedTags = normalizePromptScopeTags(prompt.tags);
    if (normalizedTags) return normalizedTags;
    const tags: string[] = [];
    if (prompt.featureTag) tags.push(prompt.featureTag);
    if (prompt.followUpOnly) tags.push("followup");
    return tags;
}

export function getTagProfileId(tags: string[], profiles: TagProfile[] = CONTENT_SCOPE_TAG_PROFILES): string {
    const matched = profiles.find((profile) => areTagsEqual(profile.tags, tags));
    return matched?.id ?? "__custom__";
}

export function getTagsLabel(tags: string[], profiles: TagProfile[] = CONTENT_SCOPE_TAG_PROFILES): string {
    if (tags.length === 0) return "通用";
    const matched = profiles.find((profile) => areTagsEqual(profile.tags, tags));
    if (matched) return matched.label;
    return tags.map((tag) => resolveContentTagLabel(tag)).join(" · ");
}

export function matchesActiveTags(requiredTags: string[] | null | undefined, activeTags: string[]): boolean {
    if (!requiredTags || requiredTags.length === 0) return true;
    return requiredTags.every((tag) => activeTags.includes(tag));
}

export function filterTagScopedItems<T extends { tags?: string[] }>(items: T[], activeTags: string[]): T[] {
    return items.filter((item) => matchesActiveTags(item.tags, activeTags));
}

export function getActiveAppTags(
    appId: string,
    options?: { appTags?: string[]; followUpCount?: number },
): string[] {
    if (options?.appTags) return [...options.appTags];
    return [appId, ...((options?.followUpCount ?? 0) > 0 ? ["followup"] : [])];
}
