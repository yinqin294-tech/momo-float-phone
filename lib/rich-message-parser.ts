/**
 * Shared rich-media message parser.
 *
 * Parse order:
 *   1. parseStateValues() → extract [好感度:72] etc.
 *   2. Extract [状态栏]...[/状态栏] display-only status panel
 *   3. Extract [内心]...[/内心] inner monologue
 *   4. split(/\n\n+/) → split by double newlines
 *   5. Parse each segment for rich-media markers (direct matching, no placeholders)
 */

import type { ChatMessage } from "./chat-storage";
import type { StateValue } from "./chat-storage";
import { parseStateValues, mergeStateValues } from "./state-value-parser";
import { stripActionShells } from "./action-parser";
import { stripTextToolDirectives } from "./text-tool-protocol";
import { parseCalendarReminderControls, stripCalendarReminderControls, type ParsedCalendarReminder } from "./life-memory-bridge";
import {
    parseGroupActivityProtocols,
    stripGroupActivityProtocols,
    type ParsedGroupChainOp,
    type ParsedGroupPollOp,
} from "./group-activity";
import {
    formatCustomAppDirectiveSummary,
    getCustomAppDirectiveSyntaxHead,
    loadCustomAppChatDirectives,
    splitCustomAppDirectiveArgs,
    type RegisteredCustomAppChatDirective,
} from "./custom-app-chat-directives";

// ── Types ──────────────────────────────────────────────

export interface ParsedMessagePart {
    content: string;
    mediaType?: ChatMessage["mediaType"];
    mediaData?: ChatMessage["mediaData"];
}

export interface ParsedLifeStatusUpdate {
    activity: string;
    location?: string;
    availability?: "available" | "busy" | "unreachable";
    durationMinutes?: number;
}

export interface ParsedScheduleChangeProposal {
    activity: string;
    location?: string;
    availability?: "available" | "busy" | "unreachable";
    durationMinutes?: number;
    note?: string;
}

export interface ParsedLifeCommitmentUpdate {
    kind: "once" | "habit" | "restraint";
    title: string;
    targetDate?: string;
}

export type ParsedAccountProposal =
    | {
        kind: "spend";
        amount: number;
        title: string;
        category?: string;
        paymentHint?: string;
    }
    | {
        kind: "propose_subcard";
        monthlyLimit: number;
        singleLimit: number;
        note?: string;
    }
    | {
        kind: "request_payment";
        requestKind: "collect" | "pay_for_me";
        amount: number;
        title: string;
        note?: string;
    }
    | {
        kind: "bank_deposit";
        amount: number;
    }
    | {
        kind: "bank_withdraw";
        amount: number;
    }
    | {
        kind: "stock_buy";
        code: string;
        shares: number;
    }
    | {
        kind: "stock_sell";
        code: string;
        shares: number;
    }
    | {
        kind: "company_reduce_stake";
        companyNameOrId: string;
        reduceRatio: number;
    }
    | {
        kind: "shop_buy";
        productName: string;
        amount: number;
        paymentHint?: string;
    }
    | {
        kind: "shop_gift";
        productName: string;
        amount: number;
        giftNote?: string;
    }
    | {
        kind: "shop_pay_for_me";
        productName: string;
        amount: number;
        note?: string;
    }
    | {
        kind: "shop_cancel";
        keyword?: string;
    }
    | {
        kind: "shop_refund";
        keyword?: string;
        reason?: string;
    }
    | {
        kind: "shop_share_product";
        query: string;
        skuHint?: string;
    }
    | {
        kind: "intel_commission";
        targetName: string;
        channelHint?: string;
        gradeHint?: string;
        executorHint?: string;
    };

export interface ParsedChatLiveStateOps {
    /** 心里留下的刺：非空字符串=更新；空字符串 ""=清空翻篇；undefined=本轮未变更 */
    residue?: string;
    /** 合法已读不回 */
    readOnly?: boolean;
    /** 2 秒内短时撤回的原话列表（单轮最多保留 2 条） */
    recalls?: string[];
    /** 角色对当前用户的朋友圈屏蔽控制 */
    moments?: "block" | "unblock";
    /** 角色反向拉黑当前用户控制 */
    blockUser?: "block" | "unblock";
    /** 强硬人设直接切入线下模式/对质场景的简述 */
    goOffline?: string;
}

export interface ParsedAIResponse {
    parts: ParsedMessagePart[];
    /** 与历史合并后的完整状态快照（用于状态链传递与下一轮提示词） */
    stateValues: StateValue[];
    /** 本轮回复实际输出的状态值（未合并历史；漏输出时为空，内心卡片按此渲染） */
    freshStateValues: StateValue[];
    statusPanel: string;
    innerMonologue: string;
    /** 角色在回复中主动设置的“TA 给用户的备注”；控制标记本身不展示。 */
    characterRemarkForUser?: string;
    /** 角色在聊天中当场决定的实时生活状态变更（隐藏控制标记） */
    lifeStatusUpdate?: ParsedLifeStatusUpdate;
    /** 角色在聊天中临时改变接下来计划的提议（可由 [改日程:...] 或 [生活状态:...] 触发） */
    scheduleChangeProposal?: ParsedScheduleChangeProposal;
    /** 阶段 B：角色在聊天或剧情中主动开启/关闭对你的地图位置共享（隐藏控制标记） */
    locationShareUpdate?: boolean;
    /** 角色在聊天中达成的新约定/习惯/克制（隐藏控制标记） */
    lifeCommitmentUpdate?: ParsedLifeCommitmentUpdate;
    /** 角色在私聊/群聊中明确约定某天要做的事（立即写入日历备忘录，不展示标记） */
    calendarReminders?: ParsedCalendarReminder[];
    /** 角色在聊天中发出的隐藏资金/副卡/收款提议（已从正文剥离，交代码校验后才生效） */
    accountProposals?: ParsedAccountProposal[];
    /** 活人感与真实手机权限隐藏控制协议（<chat_live_state>...</chat_live_state>） */
    liveStateOps?: ParsedChatLiveStateOps;
    /** 群接龙参与隐藏协议（已从正文剥离） */
    groupChainOps?: ParsedGroupChainOp[];
    /** 群投票参与隐藏协议（已从正文剥离） */
    groupPollOps?: ParsedGroupPollOp[];
}

// ── Rich-media patterns (non-global, for single match with index) ──

// 零宽空格/BOM 等不可见字符不属于 \s，trim() 删不掉；模型输出在媒体标记后夹带
// 这类字符时，会被切成一个"非空但渲染不可见"的段落，最终显示成一个空气泡。
// 不能直接从内容里删除这些字符——U+200D 是组合 emoji 的连接符，U+200C 在部分
// 文字里有语义——所以只在"判空"时把它们视同空白。
const INVISIBLE_OR_WHITESPACE_ONLY_RE = new RegExp(
    "^[\\s\\u00AD\\u034F\\u180E\\u200B-\\u200F\\u2060-\\u2064\\uFEFF]*$",
);

/** 内容是否没有任何可见字符（空串、空白、零宽字符/BOM 等的任意组合） */
export function isInvisibleOrWhitespaceOnly(text: string): boolean {
    return INVISIBLE_OR_WHITESPACE_ONLY_RE.test(text);
}

const C = "\\s*[：:]\\s*"; // half-width or full-width colon, allowing surrounding spaces

function parseMuteMinutes(num?: string, unit?: string): number {
    const n = parseInt(num || "", 10);
    if (!Number.isFinite(n) || n <= 0) return 10;
    if (unit === "天") return n * 1440;
    if (unit === "小时") return n * 60;
    return n;
}

const RICH_PATTERNS: {
    regex: RegExp;
    build: (m: RegExpMatchArray) => ParsedMessagePart;
}[] = [
    {
        // 3段格式：[红包:金额:个数:留言]
        regex: new RegExp(`\\[红包${C}(\\d+(?:\\.\\d+)?)${C}(\\d+)${C}([^\\]]*)\\]`),
        build: (m) => ({
            content: "",
            mediaType: "red_packet",
            mediaData: { amount: parseFloat(m[1]), count: parseInt(m[2], 10), label: m[3] || "恭喜发财", status: "pending" },
        }),
    },
    {
        // 2段格式（向后兼容）：[红包:金额:留言]
        regex: new RegExp(`\\[红包${C}(\\d+(?:\\.\\d+)?)${C}([^\\]]*)\\]`),
        build: (m) => ({
            content: "",
            mediaType: "red_packet",
            mediaData: { amount: parseFloat(m[1]), count: 1, label: m[2] || "恭喜发财", status: "pending" },
        }),
    },
    {
        // 兼容两种格式：[转账:金额:留言] (1:1) 和 [转账:金额:留言:转账人:收款人] (群聊)
        regex: /\[转账[：:](\d+(?:\.\d+)?)[：:]([^\]：:]*?)(?:[：:]([^\]：:]*?)[：:]([^\]]*?))?\]/,
        build: (m) => ({
            content: "",
            mediaType: "transfer",
            mediaData: {
                amount: parseFloat(m[1]),
                label: m[2]?.trim() || "转账",
                status: "pending" as const,
                senderName: m[3]?.trim() || "",
                recipientName: m[4]?.trim() || "",
            },
        }),
    },
    {
        // [代付请求:总金额:商品名/详情/价格/数量; 商品名/详情/价格/数量]
        regex: /\[代付请求[：:](\d+(?:\.\d+)?)[：:]([^\]]+)\]/,
        build: (m) => ({
            content: "",
            mediaType: "payment_request" as const,
            mediaData: {
                amount: parseFloat(m[1]),
                paymentRequestAmountLabel: m[1],
                paymentRequestItemsText: m[2].trim(),
                label: "代付请求",
                status: "pending" as const,
                paymentRequestedAt: new Date().toISOString(),
            },
        }),
    },
    {
        // [借条:借入|借出:金额:期限天数:年化利率%:事由] 或兼容 [借条:金额:期限天数:年化利率%:事由]
        regex: /\[借条[：:](?:(借入|向你借|借出|借给你)[：:])?(\d+(?:\.\d+)?)(?:[：:](\d+)天?)?(?:[：:](\d+(?:\.\d+)?)%?)?(?:[：:]([^\]]*))?\]/,
        build: (m) => {
            const rawDir = (m[1] || "").trim();
            const iouDirection: "borrow" | "lend" =
                rawDir === "借出" || rawDir === "借给你" ? "lend" : "borrow";
            const amount = Math.max(1, Math.round(parseFloat(m[2]) || 0));
            const termDays = Math.max(1, Math.min(1095, parseInt(m[3] || "30", 10) || 30));
            const rawRate = parseFloat(m[4] || "0") || 0;
            const annualRate = rawRate > 1 ? Number((rawRate / 100).toFixed(4)) : Number(rawRate.toFixed(4));
            const note = (m[5] || "日常资金周转").trim() || "日常资金周转";
            return {
                content: "",
                mediaType: "iou" as const,
                mediaData: {
                    amount,
                    label: note,
                    status: "pending" as const,
                    iouDirection,
                    iouTermDays: termDays,
                    iouAnnualRate: annualRate,
                },
            };
        },
    },
    {
        // 群聊赠礼：[礼物:商品名:收礼人]，兼容旧格式：[礼物:商品名:送给收礼人]
        regex: new RegExp(`\\[礼物${C}([^\\]：:]+)${C}(?:送给)?([^\\]]+)\\]`),
        build: (m) => {
            const giftName = m[1].trim();
            return {
                content: "",
                mediaType: "gift" as const,
                mediaData: {
                    giftName,
                    label: giftName,
                    recipientName: m[2].trim(),
                    giftMerchantLabel: "角色赠礼",
                    giftPriceLabel: "心意礼物",
                    giftSentAt: new Date().toISOString(),
                },
            };
        },
    },
    {
        // 私聊赠礼：[礼物:商品名]
        regex: new RegExp(`\\[礼物${C}([^\\]]+)\\]`),
        build: (m) => {
            const giftName = m[1].trim();
            return {
                content: "",
                mediaType: "gift" as const,
                mediaData: {
                    giftName,
                    label: giftName,
                    giftMerchantLabel: "角色赠礼",
                    giftPriceLabel: "心意礼物",
                    giftSentAt: new Date().toISOString(),
                },
            };
        },
    },
    {
        // 推荐联系人名片：[名片:角色名]。名字在渲染时按推荐人同世界实时解析，
        // 查无此人也放行成卡——点击后可现场生成该角色档案（幻觉转建档）。
        regex: new RegExp(`\\[名片${C}([^\\]]+)\\]`),
        build: (m) => ({
            content: "",
            mediaType: "contact_card" as const,
            mediaData: { contactCardName: m[1].trim(), label: m[1].trim() },
        }),
    },
    {
        regex: new RegExp(`\\[照片${C}(使用参考图|不使用参考图)${C}([^\\]]+)\\]`),
        build: (m) => {
            const label = m[2].trim();
            return {
                content: "",
                mediaType: "image" as const,
                mediaData: {
                    label,
                    useReferenceImage: m[1] === "使用参考图",
                    // Permission gate only. The image service makes the final
                    // decision from this text-model-authored description.
                    useUserReferenceImage: true,
                },
            };
        },
    },
    {
        regex: new RegExp(`\\[照片${C}([^\\]]+)\\]`),
        build: (m) => {
            const label = m[1].trim();
            return {
                content: "",
                mediaType: "image",
                mediaData: {
                    label,
                    useReferenceImage: /(?:自拍|对镜拍|selfie)/i.test(label),
                    useUserReferenceImage: true,
                },
            };
        },
    },
    {
        regex: new RegExp(`\\[位置${C}([^\\]]+)\\]`),
        build: (m) => ({
            content: "",
            mediaType: "location",
            mediaData: { label: m[1] },
        }),
    },
    {
        regex: /\[([^\]]+)拍了拍([^\]]+)\]/,
        build: (m) => ({
            content: "",
            mediaType: "poke" as const,
            mediaData: { pokeSender: m[1]?.trim() || "", pokeTarget: m[2]?.trim() || "" },
        }),
    },
    {
        regex: new RegExp(`\\[表情包${C}([^\\]]+)\\]`),
        build: (m) => {
            const name = m[1].trim();
            return {
                content: "",
                mediaType: "sticker" as const,
                mediaData: { label: name },
            };
        },
    },
    {
        regex: new RegExp(`\\[引用${C}([^\\]]+)\\](.+)`),
        build: (m) => ({
            content: m[2].trim(),
            mediaType: "quote" as const,
            mediaData: { quotePreview: m[1].trim() },
        }),
    },
    {
        // [音乐:歌名-歌手] or [音乐:歌名]
        regex: new RegExp(`\\[音乐${C}([^\\]]+)\\]`),
        build: (m) => {
            const raw = m[1].trim();
            const sep = raw.indexOf("-");
            const title = sep > 0 ? raw.slice(0, sep).trim() : raw;
            const artist = sep > 0 ? raw.slice(sep + 1).trim() : "";
            return {
                content: "",
                mediaType: "music" as const,
                mediaData: { musicTitle: title, musicArtist: artist, label: raw },
            };
        },
    },
    {
        // [音乐分享:歌名] — AI shares a song as a card
        regex: new RegExp(`\\[音乐分享${C}([^\\]]+)\\]`),
        build: (m) => {
            const title = m[1].trim();
            return {
                content: "",
                mediaType: "music_share" as const,
                mediaData: { musicTitle: title, label: title },
            };
        },
    },
    {
        // [语音条:文字内容] — voice message
        regex: new RegExp(`\\[语音条${C}([^\\]]+)\\]`),
        build: (m) => ({
            content: "",
            mediaType: "audio" as const,
            mediaData: { label: m[1].trim() },
        }),
    },
    {
        regex: /\[我向[^\]]+发起了语音通话\]/,
        build: () => ({ content: "", mediaType: "voice_call" as const }),
    },
    {
        regex: /\[我向[^\]]+发起了视频通话\]/,
        build: () => ({ content: "", mediaType: "video_call" as const }),
    },
    {
        // 私聊角色主动发起线下见面邀请。固定标记不展示，转为可交互卡片。
        regex: /\[(?:线下见面邀请|邀请线下见面|邀请见面)\]/,
        build: () => ({
            content: "他想邀请你见面，是否同意？",
            mediaType: "meeting_invite" as const,
            mediaData: { meetingInviteStatus: "pending" as const },
        }),
    },
    // 群聊带主语宾语的格式（优先匹配）
    {
        regex: /\[([^\]]+)领取了([^\]]+)的红包\]/,
        build: (m) => ({ content: "", mediaType: "accept_red_packet" as const, mediaData: { claimer: m[1]?.trim(), owner: m[2]?.trim() } }),
    },
    {
        regex: /\[([^\]]+)退回了([^\]]+)的红包\]/,
        build: (m) => ({ content: "", mediaType: "decline_red_packet" as const, mediaData: { claimer: m[1]?.trim(), owner: m[2]?.trim() } }),
    },
    {
        regex: /\[([^\]]+)(?:接受|领取)了([^\]]+)的转账\]/,
        build: (m) => ({ content: "", mediaType: "accept_transfer" as const, mediaData: { claimer: m[1]?.trim(), owner: m[2]?.trim() } }),
    },
    {
        regex: /\[([^\]]+)(?:拒收|退回)了([^\]]+)的转账\]/,
        build: (m) => ({ content: "", mediaType: "decline_transfer" as const, mediaData: { claimer: m[1]?.trim(), owner: m[2]?.trim() } }),
    },
    {
        regex: /\[([^\]]+)(?:接受|同意|支付|代付)了([^\]]+)的代付\]/,
        build: (m) => ({ content: "", mediaType: "accept_payment_request" as const, mediaData: { claimer: m[1]?.trim(), owner: m[2]?.trim() } }),
    },
    {
        regex: /\[([^\]]+)(?:拒绝|拒收|退回)了([^\]]+)的代付\]/,
        build: (m) => ({ content: "", mediaType: "decline_payment_request" as const, mediaData: { claimer: m[1]?.trim(), owner: m[2]?.trim() } }),
    },
    // 群管理操作（权限在 processGroupParts 校验，无权限的标签直接丢弃）
    {
        regex: /\[([^\]]+?)将群主转让给了?([^\]]+?)\]/,
        build: (m) => ({ content: "", mediaType: "group_admin_notice" as const, mediaData: { adminAction: "transfer_owner" as const, adminActorName: m[1]?.trim(), adminTargetName: m[2]?.trim() } }),
    },
    {
        regex: /\[([^\]]+?)将([^\]]+?)设为了?管理员\]/,
        build: (m) => ({ content: "", mediaType: "group_admin_notice" as const, mediaData: { adminAction: "set_admin" as const, adminActorName: m[1]?.trim(), adminTargetName: m[2]?.trim() } }),
    },
    {
        regex: /\[([^\]]+?)取消了([^\]]+?)的管理员\]/,
        build: (m) => ({ content: "", mediaType: "group_admin_notice" as const, mediaData: { adminAction: "unset_admin" as const, adminActorName: m[1]?.trim(), adminTargetName: m[2]?.trim() } }),
    },
    {
        regex: /\[([^\]]+?)将([^\]]+?)移出了?群聊\]/,
        build: (m) => ({ content: "", mediaType: "group_admin_notice" as const, mediaData: { adminAction: "kick" as const, adminActorName: m[1]?.trim(), adminTargetName: m[2]?.trim() } }),
    },
    {
        regex: /\[([^\]]+?)邀请([^\]]+?)加入了?群聊\]/,
        build: (m) => ({ content: "", mediaType: "group_admin_notice" as const, mediaData: { adminAction: "invite" as const, adminActorName: m[1]?.trim(), adminTargetName: m[2]?.trim() } }),
    },
    {
        // [A将B禁言30分钟]（必须先于下面的宽松模式，否则 "A将B禁言了1天" 会被错误拆分）
        regex: /\[([^\]：:]+?)将([^\]：:]+?)禁言(?:了)?\s*(\d+)?\s*(分钟|小时|天)?\]/,
        build: (m) => ({
            content: "",
            mediaType: "group_admin_notice" as const,
            mediaData: {
                adminAction: "mute" as const,
                adminActorName: m[1]?.trim(),
                adminTargetName: m[2]?.trim(),
                adminMuteMinutes: parseMuteMinutes(m[3], m[4]),
            },
        }),
    },
    {
        // [A禁言了B:30分钟] / [A禁言了B]（默认10分钟）
        regex: /\[([^\]：:]+?)禁言了([^\]：:]+?)(?:[：:]\s*(\d+)\s*(分钟|小时|天))?\]/,
        build: (m) => ({
            content: "",
            mediaType: "group_admin_notice" as const,
            mediaData: {
                adminAction: "mute" as const,
                adminActorName: m[1]?.trim(),
                adminTargetName: m[2]?.trim(),
                adminMuteMinutes: parseMuteMinutes(m[3], m[4]),
            },
        }),
    },
    {
        regex: /\[([^\]]+?)解除了([^\]]+?)的禁言\]/,
        build: (m) => ({ content: "", mediaType: "group_admin_notice" as const, mediaData: { adminAction: "unmute" as const, adminActorName: m[1]?.trim(), adminTargetName: m[2]?.trim() } }),
    },
    // 1:1 简单格式（兼容）
    {
        regex: /\[领取红包\]/,
        build: () => ({ content: "", mediaType: "accept_red_packet" as const }),
    },
    {
        regex: /\[拒收红包\]/,
        build: () => ({ content: "", mediaType: "decline_red_packet" as const }),
    },
    {
        regex: /\[(?:接受|领取)转账\]/,
        build: () => ({ content: "", mediaType: "accept_transfer" as const }),
    },
    {
        regex: /\[拒收转账\]/,
        build: () => ({ content: "", mediaType: "decline_transfer" as const }),
    },
    {
        regex: /\[接受代付\]/,
        build: () => ({ content: "", mediaType: "accept_payment_request" as const }),
    },
    {
        regex: /\[拒绝代付\]/,
        build: () => ({ content: "", mediaType: "decline_payment_request" as const }),
    },
    {
        regex: /[\[【]\s*(?:同意借条|接受借条|确认借条)\s*[\]】]/,
        build: () => ({ content: "", mediaType: "accept_iou" as const }),
    },
    {
        regex: /[\[【]\s*(?:拒绝借条|退回借条)\s*[\]】]/,
        build: () => ({ content: "", mediaType: "decline_iou" as const }),
    },
    {
        regex: /[\[【]\s*(?:免除借条|借条转赠与)\s*[\]】]/,
        build: () => ({ content: "", mediaType: "forgive_iou" as const }),
    },
];

type RichPatternCandidate = {
    index: number;
    matchText: string;
    build: () => ParsedMessagePart;
};

function syntaxArgLabels(syntax: string | undefined): string[] {
    const text = String(syntax ?? "").trim();
    const body = text.startsWith("[") && text.endsWith("]") ? text.slice(1, -1) : text;
    const parts = body.split(/[：:]/).map(item => item.trim()).filter(Boolean);
    return parts.slice(1).map((item, index) => (
        item
            .replace(/[<>{}\[\]【】]/g, "")
            .replace(/^(参数|内容)$/, `参数${index + 1}`)
            .slice(0, 24)
            || `参数${index + 1}`
    ));
}

type DirectiveCardInterpolationContext = {
    args: string[];
    argLabels: string[];
    raw: string;
    summary: string;
    directive: RegisteredCustomAppChatDirective;
};

function buildDirectiveCardTokenMap(ctx: DirectiveCardInterpolationContext): Map<string, string> {
    const tokens = new Map<string, string>();
    tokens.set("raw", ctx.raw);
    tokens.set("summary", ctx.summary);
    tokens.set("directive", ctx.directive.label);
    tokens.set("label", ctx.directive.label);
    tokens.set("app", ctx.directive.appName);
    tokens.set("appName", ctx.directive.appName);
    ctx.args.forEach((arg, index) => {
        const oneBased = String(index + 1);
        tokens.set(`arg${oneBased}`, arg);
        tokens.set(`参数${oneBased}`, arg);
        tokens.set(oneBased, arg);
        const label = ctx.argLabels[index];
        if (label) tokens.set(label, arg);
    });
    return tokens;
}

function interpolateDirectiveCardValue(value: unknown, tokens: Map<string, string>): unknown {
    if (typeof value === "string") {
        return value.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (match, token: string) => {
            const key = token.trim();
            return tokens.has(key) ? tokens.get(key)! : match;
        });
    }
    if (Array.isArray(value)) {
        return value.map(item => interpolateDirectiveCardValue(item, tokens));
    }
    if (value && typeof value === "object") {
        const result: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
            result[key] = interpolateDirectiveCardValue(item, tokens);
        }
        return result;
    }
    return value;
}

function interpolateDirectiveCardLayout(
    card: unknown,
    ctx: DirectiveCardInterpolationContext,
): Record<string, unknown> | null {
    if (!card || typeof card !== "object" || Array.isArray(card)) return null;
    return interpolateDirectiveCardValue(card, buildDirectiveCardTokenMap(ctx)) as Record<string, unknown>;
}

function buildCustomAppDirectivePart(
    directive: RegisteredCustomAppChatDirective,
    args: string[],
    raw: string,
): ParsedMessagePart {
    const summary = formatCustomAppDirectiveSummary(directive, args);
    const title = directive.title || directive.label;
    const argLabels = syntaxArgLabels(directive.syntax);
    const defaultLayout = {
        appLabel: directive.appLabel || directive.appName,
        title,
        subtitle: "",
        body: "",
        status: directive.status || "待确认",
        accentColor: directive.accentColor || "",
        sections: args.length > 0 ? [{
            rows: args.map((arg, index) => ({
                label: argLabels[index] || `参数${index + 1}`,
                value: arg,
            })),
        }] : [],
        actions: directive.actions && directive.actions.length > 0
            ? directive.actions
            : [{ label: "查看", style: "default" }],
    };
    const customLayout = interpolateDirectiveCardLayout(directive.card, {
        args,
        argLabels,
        raw,
        summary,
        directive,
    });
    return {
        content: summary,
        mediaType: "app_card",
        mediaData: {
            appId: directive.appId,
            appName: directive.appName,
            appCardTitle: title,
            appCardBody: "",
            appCardSummary: summary,
            appCardTone: directive.tone,
            appDirectiveId: directive.id,
            appDirectiveLabel: directive.label,
            appDirectiveArgs: args,
            appDirectiveRaw: raw,
            appSceneId: directive.sceneId,
            appSceneTag: directive.sceneTag,
            appTags: directive.tags,
            appHistoryText: summary,
            appCardLayout: customLayout
                ? { ...defaultLayout, ...customLayout }
                : defaultLayout,
        },
    };
}

function findBuiltInRichCandidate(segment: string): RichPatternCandidate | null {
    let best: { index: number; m: RegExpMatchArray; build: (m: RegExpMatchArray) => ParsedMessagePart } | null = null;
    for (const { regex, build } of RICH_PATTERNS) {
        const m = segment.match(regex);
        if (m && m.index !== undefined && (best === null || m.index < best.index)) {
            best = { index: m.index, m, build };
        }
    }
    if (!best) return null;
    const candidate = best;
    return {
        index: best.index,
        matchText: best.m[0],
        build: () => candidate.build(candidate.m),
    };
}

function findCustomAppRichCandidate(segment: string): RichPatternCandidate | null {
    const directives = loadCustomAppChatDirectives();
    if (directives.length === 0) return null;
    const bySyntaxHead = new Map(directives.map(item => [getCustomAppDirectiveSyntaxHead(item.syntax), item]));
    const bracketPattern = /\[([^\]\n：:]{1,24})([：:][^\]\n]*)?\]/g;
    let match: RegExpExecArray | null;
    while ((match = bracketPattern.exec(segment)) !== null) {
        const directive = bySyntaxHead.get(match[1].trim());
        if (!directive) continue;
        const args = splitCustomAppDirectiveArgs(match[2] || "");
        const raw = match[0];
        return {
            index: match.index,
            matchText: raw,
            build: () => buildCustomAppDirectivePart(directive, args, raw),
        };
    }
    return null;
}

// ── Structured hidden block extraction ───────────────────

function extractBracketBlock(text: string, tag: string): { cleaned: string; content: string } {
    let content = "";
    let cleaned = text;
    const escapedTag = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rx = new RegExp(`\\[${escapedTag}\\]([\\s\\S]*?)\\[\\/${escapedTag}\\]`, "g");

    let match;
    while ((match = rx.exec(cleaned)) !== null) {
        const block = match[1].trim();
        if (!block) continue;
        if (content) content += "\n\n";
        content += block;
    }
    cleaned = cleaned.replace(rx, "").trim();

    return { cleaned, content };
}

type MeetingInviteExtraction = {
    cleaned: string;
    raw: string;
    fields: Record<string, string>;
};

function parseMeetingInviteFields(raw: string): Record<string, string> {
    const fields: Record<string, string> = {};
    for (const line of raw.split(/\r?\n/)) {
        const match = line.match(/^\s*([^=：:]{1,30})\s*[=：:]\s*(.*?)\s*$/);
        if (!match) continue;
        const key = match[1].trim();
        const value = match[2].trim();
        if (key && value) fields[key] = value;
    }
    return fields;
}

/**
 * 邀请卡片与自定义状态栏一样保存“原始字段 → HTML 渲染”。
 * 自定义字段使用不可见的 [邀请见面] 包裹稳定识别；默认五字段格式也允许裸输出，
 * 兼容用户直接给模型看的示例，不要求把控制标签展示在聊天中。
 */
function extractMeetingInvite(text: string): MeetingInviteExtraction {
    let raw = "";
    let cleaned = text;
    const wrapped = /\[(?:邀请见面|线下见面邀请)\]([\s\S]*?)\[\/(?:邀请见面|线下见面邀请)\]/i.exec(cleaned);
    if (wrapped) {
        raw = wrapped[1].trim();
        cleaned = `${cleaned.slice(0, wrapped.index)}${cleaned.slice(wrapped.index + wrapped[0].length)}`.trim();
        return { cleaned, raw, fields: parseMeetingInviteFields(raw) };
    }

    const lines = cleaned.split(/\r?\n/);
    const start = lines.findIndex(line => /^\s*邀请人\s*[=：:]/.test(line));
    if (start < 0) return { cleaned, raw: "", fields: {} };

    let end = start;
    const block: string[] = [];
    for (let index = start; index < lines.length; index += 1) {
        const line = lines[index];
        if (!line.trim()) {
            if (block.length > 0) block.push(line);
            end = index + 1;
            continue;
        }
        if (!/^\s*[^=：:\n]{1,30}\s*[=：:]\s*/.test(line)) break;
        block.push(line);
        end = index + 1;
    }
    raw = block.join("\n").trim();
    const fields = parseMeetingInviteFields(raw);
    // 裸格式必须满足默认核心字段，避免把普通聊天里的“邀请人=”误判为卡片。
    if (!fields["标题"] || !fields["说明"] || !fields["同意反应"] || !fields["拒绝反应"]) {
        return { cleaned, raw: "", fields: {} };
    }
    lines.splice(start, end - start);
    cleaned = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
    return { cleaned, raw, fields };
}

// ── Segment parser ──────────────────────────────────────

/**
 * Parse a segment for rich-media markers.
 * If found, splits into before-text + media + recurse(after-text).
 * If not found, pushes as plain text.
 */
function parseSegment(segment: string, parts: ParsedMessagePart[]) {
    // Pick the rich marker that appears EARLIEST in the text, not the first
    // pattern that happens to match. Otherwise, when an earlier-in-text marker
    // (e.g. [表情包:x]) belongs to a pattern listed after a later-in-text marker
    // (e.g. [...拍了拍...]), the earlier marker lands in the un-parsed `before`
    // chunk and leaks as literal text. Ties keep list order (priority).
    const builtIn = findBuiltInRichCandidate(segment);
    const customApp = findCustomAppRichCandidate(segment);
    const best = customApp && (!builtIn || customApp.index < builtIn.index) ? customApp : builtIn;

    if (best) {
        const before = segment.slice(0, best.index).trim();
        const after = segment.slice(best.index + best.matchText.length).trim();

        // `before` is guaranteed marker-free (we chose the earliest marker).
        if (before) parts.push({ content: before });
        parts.push(best.build());
        if (after) parseSegment(after, parts);
        return;
    }

    // No rich media — plain text
    parts.push({ content: segment });
}

// ── Main parser ──────────────────────────────────────────

function parseLifeStatusControl(rawText: string): ParsedLifeStatusUpdate | undefined {
    const match = rawText.match(/[\[【]\s*生活状态\s*[：:]\s*([^\]】\n]{1,120})\s*[\]】]/);
    if (!match) return undefined;
    const segments = match[1].split(/[|｜]/).map(s => s.trim());
    const activity = segments[0] || "";
    if (!activity) return undefined;
    const location = segments[1] || undefined;
    const rawAvail = (segments[2] || "").toLowerCase();
    let availability: ParsedLifeStatusUpdate["availability"] = "available";
    if (rawAvail.includes("不可触达") || rawAvail === "unreachable") availability = "unreachable";
    else if (rawAvail.includes("忙碌") || rawAvail === "busy") availability = "busy";
    const durRaw = segments[3] ? parseInt(segments[3].replace(/[^\d]/g, ""), 10) : NaN;
    const durationMinutes = Number.isFinite(durRaw) && durRaw > 0 ? Math.min(360, durRaw) : undefined;
    return { activity, location, availability, durationMinutes };
}

const SCHEDULE_CHANGE_CONTROL_RE = /[\[【]\s*(?:改日程|变更日程|调整日程)\s*[：:]\s*([^\]】\n]{1,140})\s*[\]】]/;

function parseScheduleChangeControl(rawText: string): ParsedScheduleChangeProposal | undefined {
    const match = rawText.match(SCHEDULE_CHANGE_CONTROL_RE);
    if (!match) return undefined;
    const segments = match[1].split(/[|｜]/).map(s => s.trim());
    const activity = segments[0]?.slice(0, 40) || "";
    if (!activity) return undefined;
    const location = segments[1] ? segments[1].slice(0, 32) : undefined;
    const rawAvail = segments[2] || "";
    let availability: ParsedScheduleChangeProposal["availability"];
    if (rawAvail === "busy" || rawAvail.includes("忙")) availability = "busy";
    else if (rawAvail === "unreachable" || rawAvail.includes("不可") || rawAvail.includes("静音") || rawAvail.includes("睡")) availability = "unreachable";
    else if (rawAvail) availability = "available";
    const durRaw = segments[3] ? parseInt(segments[3].replace(/[^\d]/g, ""), 10) : NaN;
    const durationMinutes = Number.isFinite(durRaw) && durRaw > 0 ? Math.min(240, durRaw) : undefined;
    const note = segments[4] ? segments[4].slice(0, 80) : undefined;
    return { activity, location, availability, durationMinutes, note };
}

function parseLifeCommitmentControl(rawText: string): ParsedLifeCommitmentUpdate | undefined {
    const match = rawText.match(/[\[【]\s*生活约定\s*[：:]\s*([^\]】\n]{1,120})\s*[\]】]/);
    if (!match) return undefined;
    const segments = match[1].split(/[|｜]/).map(s => s.trim());
    if (segments.length < 2) {
        const title = segments[0];
        return title ? { kind: "once", title } : undefined;
    }
    const rawKind = segments[0];
    let kind: ParsedLifeCommitmentUpdate["kind"] = "once";
    if (rawKind.includes("习惯") || rawKind.includes("目标") || rawKind === "habit") kind = "habit";
    else if (rawKind.includes("克制") || rawKind === "restraint") kind = "restraint";
    const title = segments[1];
    if (!title) return undefined;
    const targetDate = segments[2] && /^\d{4}-\d{2}-\d{2}$/.test(segments[2]) ? segments[2] : undefined;
    return { kind, title, targetDate };
}

const ACCOUNT_PROPOSAL_SPEND_RE = /[\[【]\s*(?:账户花销|花销提议|记账支出)\s*[：:]\s*([^\]】\n]{1,120})\s*[\]】]/g;
const ACCOUNT_PROPOSAL_SUBCARD_RE = /[\[【]\s*(?:副卡提议|开通副卡)\s*[：:]\s*([^\]】\n]{1,120})\s*[\]】]/g;
const ACCOUNT_PROPOSAL_COLLECT_RE = /[\[【]\s*(?:收款请求|向用户收款)\s*[：:]\s*([^\]】\n]{1,120})\s*[\]】]/g;
const FINANCE_PROPOSAL_DEPOSIT_RE = /[\[【]\s*(?:银行存款|存入活期)\s*[：:]\s*([^\]】\n]{1,60})\s*[\]】]/g;
const FINANCE_PROPOSAL_WITHDRAW_RE = /[\[【]\s*(?:银行取款|支取活期)\s*[：:]\s*([^\]】\n]{1,60})\s*[\]】]/g;
const FINANCE_PROPOSAL_STOCK_BUY_RE = /[\[【]\s*(?:股票买入|买入股票)\s*[：:]\s*([^\]】\n]{1,80})\s*[\]】]/g;
const FINANCE_PROPOSAL_STOCK_SELL_RE = /[\[【]\s*(?:股票卖出|卖出股票)\s*[：:]\s*([^\]】\n]{1,80})\s*[\]】]/g;
const FINANCE_PROPOSAL_REDUCE_STAKE_RE = /[\[【]\s*(?:股权减持|减持自家股票)\s*[：:]\s*([^\]】\n]{1,80})\s*[\]】]/g;
const SHOP_PROPOSAL_BUY_RE = /[\[【]\s*(?:网购|买东西|商城购买)\s*[：:]\s*([^\]】\n]{1,80})\s*[\]】]/g;
const SHOP_PROPOSAL_GIFT_RE = /[\[【]\s*(?:网购送礼|送礼网购)\s*[：:]\s*([^\]】\n]{1,120})\s*[\]】]/g;
const SHOP_PROPOSAL_PAY_FOR_ME_RE = /[\[【]\s*(?:帮我付|求代付|代付一下)\s*[：:]\s*([^\]】\n]{1,100})\s*[\]】]/g;
const SHOP_PROPOSAL_CANCEL_RE = /[\[【]\s*(?:取消订单|取消网购)\s*[：:]\s*([^\]】\n]{1,60})\s*[\]】]/g;
const SHOP_PROPOSAL_REFUND_RE = /[\[【]\s*(?:申请退款|网购退款)\s*[：:]\s*([^\]】\n]{1,100})\s*[\]】]/g;
const SHOP_PROPOSAL_SHARE_RE = /[\[【]\s*(?:分享商品|商品分享|发商品)\s*[：:]\s*([^\]】\n]{1,100})\s*[\]】]/g;
const INTEL_PROPOSAL_COMMISSION_RE = /[\[【]\s*(?:委托调查|找人查|情报委托|查一下)\s*[：:]\s*([^\]】\n]{1,100})\s*[\]】]/g;

function parseAccountProposalControls(rawText: string): ParsedAccountProposal[] {
    const proposals: ParsedAccountProposal[] = [];
    const parseIntPositive = (raw?: string): number => {
        const n = Math.round(Number(String(raw ?? "").replace(/[¥￥元,\s]/g, "")));
        return Number.isFinite(n) && n > 0 ? n : 0;
    };

    for (const match of rawText.matchAll(ACCOUNT_PROPOSAL_SPEND_RE)) {
        const segs = match[1].split(/[：:|｜]/).map(s => s.trim()).filter(Boolean);
        const amount = parseIntPositive(segs[0]);
        const title = segs[1] || "日常花销";
        const seg2 = segs[2];
        const seg3 = segs[3];
        const isPayHint = (s?: string) => Boolean(s && /银行卡|储蓄卡|日常卡|黑卡|白金卡|副卡|亲情卡|家族卡|零钱|钱包|现金/.test(s));
        const category = !seg3 && isPayHint(seg2) ? undefined : seg2;
        const paymentHint = seg3 || (isPayHint(seg2) ? seg2 : undefined);
        if (amount > 0) {
            proposals.push({ kind: "spend", amount, title, category, ...(paymentHint ? { paymentHint } : {}) });
        }
    }

    for (const match of rawText.matchAll(ACCOUNT_PROPOSAL_SUBCARD_RE)) {
        const segs = match[1].split(/[：:|｜]/).map(s => s.trim()).filter(Boolean);
        const monthlyLimit = parseIntPositive(segs[0]);
        if (monthlyLimit <= 0) continue;
        const secondAsNum = parseIntPositive(segs[1]);
        const singleLimit = secondAsNum > 0 ? Math.min(monthlyLimit, secondAsNum) : Math.max(1, Math.round(monthlyLimit * 0.4));
        const note = secondAsNum > 0 ? segs[2] : segs[1];
        proposals.push({ kind: "propose_subcard", monthlyLimit, singleLimit, note });
    }

    for (const match of rawText.matchAll(ACCOUNT_PROPOSAL_COLLECT_RE)) {
        const segs = match[1].split(/[：:|｜]/).map(s => s.trim()).filter(Boolean);
        const amount = parseIntPositive(segs[0]);
        const title = segs[1] || "收款请求";
        const note = segs[2];
        if (amount > 0) {
            proposals.push({ kind: "request_payment", requestKind: "collect", amount, title, note });
        }
    }

    for (const match of rawText.matchAll(FINANCE_PROPOSAL_DEPOSIT_RE)) {
        const amount = parseIntPositive(match[1]);
        if (amount > 0) proposals.push({ kind: "bank_deposit", amount });
    }

    for (const match of rawText.matchAll(FINANCE_PROPOSAL_WITHDRAW_RE)) {
        const amount = parseIntPositive(match[1]);
        if (amount > 0) proposals.push({ kind: "bank_withdraw", amount });
    }

    for (const match of rawText.matchAll(FINANCE_PROPOSAL_STOCK_BUY_RE)) {
        const segs = match[1].split(/[：:|｜]/).map(s => s.trim()).filter(Boolean);
        const code = segs[0] || "";
        const shares = parseIntPositive(segs[1]);
        if (code && shares > 0) proposals.push({ kind: "stock_buy", code, shares });
    }

    for (const match of rawText.matchAll(FINANCE_PROPOSAL_STOCK_SELL_RE)) {
        const segs = match[1].split(/[：:|｜]/).map(s => s.trim()).filter(Boolean);
        const code = segs[0] || "";
        const shares = parseIntPositive(segs[1]);
        if (code && shares > 0) proposals.push({ kind: "stock_sell", code, shares });
    }

    for (const match of rawText.matchAll(FINANCE_PROPOSAL_REDUCE_STAKE_RE)) {
        const segs = match[1].split(/[：:|｜]/).map(s => s.trim()).filter(Boolean);
        const companyNameOrId = segs[0] || "";
        const rawSeg = String(segs[1] || "5%").trim();
        const hasPercent = rawSeg.includes("%");
        const rawPct = parseFloat(rawSeg.replace(/%/g, ""));
        const validPct = Number.isFinite(rawPct) && rawPct > 0 ? rawPct : 5;
        const reduceRatio = hasPercent ? validPct / 100 : (validPct >= 1 ? validPct / 100 : validPct);
        if (companyNameOrId && reduceRatio > 0) {
            proposals.push({ kind: "company_reduce_stake", companyNameOrId, reduceRatio });
        }
    }

    for (const match of rawText.matchAll(SHOP_PROPOSAL_BUY_RE)) {
        const segs = match[1].split(/[：:|｜]/).map(s => s.trim()).filter(Boolean);
        const productName = segs[0] || "";
        const amount = parseIntPositive(segs[1]);
        const paymentHint = segs[2] || undefined;
        if (productName && amount > 0) {
            proposals.push({ kind: "shop_buy", productName, amount, ...(paymentHint ? { paymentHint } : {}) });
        }
    }

    for (const match of rawText.matchAll(SHOP_PROPOSAL_GIFT_RE)) {
        const segs = match[1].split(/[：:|｜]/).map(s => s.trim()).filter(Boolean);
        const productName = segs[0] || "";
        const amount = parseIntPositive(segs[1]);
        const giftNote = segs[2] || undefined;
        if (productName && amount > 0) {
            proposals.push({ kind: "shop_gift", productName, amount, giftNote });
        }
    }

    for (const match of rawText.matchAll(SHOP_PROPOSAL_PAY_FOR_ME_RE)) {
        const segs = match[1].split(/[：:|｜]/).map(s => s.trim()).filter(Boolean);
        const productName = segs[0] || "";
        const amount = parseIntPositive(segs[1]);
        const note = segs[2] || undefined;
        if (productName && amount > 0) {
            proposals.push({ kind: "shop_pay_for_me", productName, amount, note });
        }
    }

    for (const match of rawText.matchAll(SHOP_PROPOSAL_CANCEL_RE)) {
        const keyword = match[1].trim() || undefined;
        proposals.push({ kind: "shop_cancel", keyword });
    }

    for (const match of rawText.matchAll(SHOP_PROPOSAL_REFUND_RE)) {
        const segs = match[1].split(/[：:|｜]/).map(s => s.trim()).filter(Boolean);
        const keyword = segs[0] || undefined;
        const reason = segs[1] || undefined;
        proposals.push({ kind: "shop_refund", keyword, reason });
    }

    for (const match of rawText.matchAll(SHOP_PROPOSAL_SHARE_RE)) {
        const segs = match[1].split(/[|｜]/).map(s => s.trim()).filter(Boolean);
        const query = segs[0] || "";
        const skuHint = segs[1] || undefined;
        if (query) {
            proposals.push({ kind: "shop_share_product", query, skuHint });
        }
    }

    for (const match of rawText.matchAll(INTEL_PROPOSAL_COMMISSION_RE)) {
        const segs = match[1].split(/[：:|｜]/).map(s => s.trim()).filter(Boolean);
        const targetName = segs[0] || "";
        if (!targetName) continue;
        proposals.push({
            kind: "intel_commission",
            targetName,
            channelHint: segs[1] || undefined,
            gradeHint: segs[2] || undefined,
            executorHint: segs[3] || undefined,
        });
    }

    return proposals;
}

const CHAT_LIVE_STATE_BLOCK_RE = /<chat_live_state\b[^>]*>([\s\S]*?)<\/chat_live_state>/gi;
const CHAT_LIVE_STATE_UNCLOSED_RE = /<chat_live_state\b[^>]*>[\s\S]*$/gi;

/** 彻底剥离 <chat_live_state> 控制块（含流式截断导致的未闭合残留）。幂等安全。 */
export function stripChatLiveStateTags(text: string): string {
    if (!text || !text.includes("<chat_live_state")) return text;
    return text
        .replace(CHAT_LIVE_STATE_BLOCK_RE, "")
        .replace(CHAT_LIVE_STATE_UNCLOSED_RE, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

/** 从模型输出中提取 <chat_live_state>...</chat_live_state> 控制协议。 */
export function parseChatLiveStateOps(rawText: string): ParsedChatLiveStateOps | undefined {
    if (!rawText || !/<chat_live_state\b/i.test(rawText)) return undefined;
    const ops: ParsedChatLiveStateOps = {};
    let hasAny = false;

    const blocks: string[] = [];
    for (const m of rawText.matchAll(CHAT_LIVE_STATE_BLOCK_RE)) {
        if (m[1]) blocks.push(m[1]);
    }
    if (blocks.length === 0) return undefined;

    for (const body of blocks) {
        // <residue>...</residue> 或 <residue/>
        const residueEmptyRe = /<residue\s*\/>/i;
        const residueRe = /<residue\b[^>]*>([\s\S]*?)<\/residue>/gi;
        const residueMatches = Array.from(body.matchAll(residueRe));
        if (residueMatches.length > 0) {
            const rawVal = (residueMatches[residueMatches.length - 1][1] || "").trim();
            const lower = rawVal.toLowerCase();
            if (!rawVal || lower === "clear" || lower === "none" || lower === "null" || rawVal === "无" || rawVal === "清空" || rawVal === "已翻篇" || rawVal === "翻篇") {
                ops.residue = "";
            } else {
                ops.residue = rawVal.replace(/\s+/g, " ").slice(0, 180);
            }
            hasAny = true;
        } else if (residueEmptyRe.test(body)) {
            ops.residue = "";
            hasAny = true;
        }

        // <read_only/> 或 <read_only>true</read_only>
        const readOnlySelfClose = /<read_only\s*\/>/i.test(body);
        const readOnlyPair = body.match(/<read_only\b[^>]*>([\s\S]*?)<\/read_only>/i);
        if (readOnlySelfClose || (readOnlyPair && !/^(false|0|no|off)$/i.test((readOnlyPair[1] || "").trim()))) {
            ops.readOnly = true;
            hasAny = true;
        }

        // <recall>...</recall>（最多保留 2 条）
        const recalls: string[] = ops.recalls ? [...ops.recalls] : [];
        for (const rm of body.matchAll(/<recall\b[^>]*>([\s\S]*?)<\/recall>/gi)) {
            const line = (rm[1] || "").trim();
            if (line && recalls.length < 2) {
                recalls.push(line.slice(0, 400));
            }
        }
        if (recalls.length > 0) {
            ops.recalls = recalls;
            hasAny = true;
        }

        // <moments>block|unblock</moments>
        const momentsMatch = body.match(/<moments\b[^>]*>([\s\S]*?)<\/moments>/i);
        if (momentsMatch) {
            const flag = (momentsMatch[1] || "").trim().toLowerCase();
            if (flag === "block" || flag === "屏蔽" || flag === "hide") {
                ops.moments = "block";
                hasAny = true;
            } else if (flag === "unblock" || flag === "解除" || flag === "恢复" || flag === "show") {
                ops.moments = "unblock";
                hasAny = true;
            }
        }

        // <block_user>block|unblock</block_user>
        const blockMatch = body.match(/<block_user\b[^>]*>([\s\S]*?)<\/block_user>/i);
        if (blockMatch) {
            const flag = (blockMatch[1] || "").trim().toLowerCase();
            if (flag === "block" || flag === "拉黑" || flag === "true") {
                ops.blockUser = "block";
                hasAny = true;
            } else if (flag === "unblock" || flag === "解除" || flag === "解除拉黑" || flag === "false") {
                ops.blockUser = "unblock";
                hasAny = true;
            }
        }

        // <go_offline>场景衔接</go_offline>
        const offlineMatch = body.match(/<go_offline\b[^>]*>([\s\S]*?)<\/go_offline>/i);
        if (offlineMatch) {
            const desc = (offlineMatch[1] || "").replace(/\s+/g, " ").trim();
            if (desc) {
                ops.goOffline = desc.slice(0, 240);
                hasAny = true;
            }
        }
    }

    return hasAny ? ops : undefined;
}

export function parseAIResponse(rawText: string, previousState: StateValue[]): ParsedAIResponse {
    const liveStateOps = parseChatLiveStateOps(rawText);
    const liveStateStrippedRaw = stripChatLiveStateTags(rawText);
    const acceptedAvatarRecommendation = /[\[【]\s*接受头像推荐\s*[\]】]/.test(liveStateStrippedRaw);
    const declinedAvatarRecommendation = /[\[【]\s*拒绝头像推荐\s*[\]】]/.test(liveStateStrippedRaw);
    const characterRemarkMatch = liveStateStrippedRaw.match(/[\[【]\s*(?:给用户备注|给你备注|用户备注)\s*[：:]\s*([^\]】\n]{1,40})\s*[\]】]/);
    const characterRemarkForUser = characterRemarkMatch?.[1]?.trim();
    const lifeStatusUpdate = parseLifeStatusControl(liveStateStrippedRaw);
    const scheduleChangeProposal = parseScheduleChangeControl(liveStateStrippedRaw) ?? (lifeStatusUpdate
        ? {
            activity: lifeStatusUpdate.activity,
            location: lifeStatusUpdate.location,
            availability: lifeStatusUpdate.availability,
            durationMinutes: lifeStatusUpdate.durationMinutes,
        }
        : undefined);
    const lifeCommitmentUpdate = parseLifeCommitmentControl(liveStateStrippedRaw);
    const calendarReminders = parseCalendarReminderControls(liveStateStrippedRaw);
    const accountProposals = parseAccountProposalControls(liveStateStrippedRaw);
    const groupActivityParsed = parseGroupActivityProtocols(liveStateStrippedRaw);
    // 0. FIRST: extract ```html blocks and <style>+HTML before any processing
    const htmlBlockPlaceholders: { placeholder: string; original: string }[] = [];
    let protected_ = liveStateStrippedRaw;
    // Protect ```html...``` blocks
    protected_ = protected_.replace(/```html\s*\n[\s\S]*?```/g, (match) => {
        const placeholder = `\x00HTML_BLOCK_${htmlBlockPlaceholders.length}\x00`;
        htmlBlockPlaceholders.push({ placeholder, original: match });
        return placeholder;
    });
    // Protect <style>...</style> and following HTML until next double-newline + non-HTML,
    // 或者撞上 [/状态栏]、[/内心] 的闭合标签。
    // 闭合标签这一支不能省：AI 按契约在 [状态栏] 里直出 HTML 时，HTML 和闭合标签之间
    // 通常只有单换行、没有空行可停，保护段就会一路吞到 $——把 [/状态栏] 连同它后面的
    // 聊天正文一起卷进占位符。闭合标签在下面 extractBracketBlock 跑之前就没了，状态栏
    // 提取不到，整块连标签带 HTML 全泄进气泡。（"要空一行才正常"就是撞的这里。）
    protected_ = protected_.replace(/<style[\s\S]*?<\/style>[\s\S]*?(?=\n\n[^<\x00]|\s*\[\/(?:状态栏|内心)\]|$)/gi, (match) => {
        const placeholder = `\x00HTML_BLOCK_${htmlBlockPlaceholders.length}\x00`;
        htmlBlockPlaceholders.push({ placeholder, original: match });
        return placeholder;
    });

    // Helper to restore placeholders
    const restore = (text: string) => {
        let r = text;
        for (const { placeholder, original } of htmlBlockPlaceholders) {
            r = r.split(placeholder).join(original);
        }
        return r;
    };

    // 1. Parse state values
    const parsedSV = parseStateValues(protected_);
    const stateValues = mergeStateValues(previousState, parsedSV.stateValues);

    const meetingInvite = extractMeetingInvite(parsedSV.cleanText);

    // 1.5. Strip AI hallucination XML/bracket action shells
    let locationShareUpdate: boolean | undefined;
    const locShareMatches = Array.from(
        parsedSV.cleanText.matchAll(/[\[【]\s*(?:位置共享|共享位置)\s*[：:]\s*(开启|打开|关闭|停止|on|off)\s*[\]】]/gi),
    );
    if (locShareMatches.length > 0) {
        const lastFlag = (locShareMatches[locShareMatches.length - 1][1] || "").toLowerCase();
        locationShareUpdate = lastFlag === "开启" || lastFlag === "打开" || lastFlag === "on";
    }

    let actionCleaned = stripActionShells(meetingInvite.cleaned)
        .replace(/[\[【]\s*(?:接受|拒绝)头像推荐\s*[\]】]/g, "")
        .replace(/[\[【]\s*(?:给用户备注|给你备注|用户备注)\s*[：:]\s*[^\]】\n]{1,40}\s*[\]】]/g, "")
        .replace(/[\[【]\s*生活状态\s*[：:]\s*[^\]】\n]{1,120}\s*[\]】]/g, "")
        .replace(/[\[【]\s*(?:改日程|变更日程|调整日程)\s*[：:]\s*[^\]】\n]{1,140}\s*[\]】]/g, "")
        .replace(/[\[【]\s*(?:位置共享|共享位置)\s*[：:]\s*(?:开启|打开|关闭|停止|on|off)\s*[\]】]/gi, "")
        .replace(/[\[【]\s*生活约定\s*[：:]\s*[^\]】\n]{1,120}\s*[\]】]/g, "")
        .replace(ACCOUNT_PROPOSAL_SPEND_RE, "")
        .replace(ACCOUNT_PROPOSAL_SUBCARD_RE, "")
        .replace(ACCOUNT_PROPOSAL_COLLECT_RE, "")
        .replace(FINANCE_PROPOSAL_DEPOSIT_RE, "")
        .replace(FINANCE_PROPOSAL_WITHDRAW_RE, "")
        .replace(FINANCE_PROPOSAL_STOCK_BUY_RE, "")
        .replace(FINANCE_PROPOSAL_STOCK_SELL_RE, "")
        .replace(FINANCE_PROPOSAL_REDUCE_STAKE_RE, "")
        .replace(SHOP_PROPOSAL_BUY_RE, "")
        .replace(SHOP_PROPOSAL_GIFT_RE, "")
        .replace(SHOP_PROPOSAL_PAY_FOR_ME_RE, "")
        .replace(SHOP_PROPOSAL_CANCEL_RE, "")
        .replace(SHOP_PROPOSAL_REFUND_RE, "")
        .replace(SHOP_PROPOSAL_SHARE_RE, "")
        .replace(INTEL_PROPOSAL_COMMISSION_RE, "")
        .trim();
    actionCleaned = stripGroupActivityProtocols(stripCalendarReminderControls(actionCleaned)).trim();
    // 模型只返回控制标记时也保留一条自然可见的答复；否则没有消息落库，
    // 共享消息层便无法执行这次头像选择。
    if (!actionCleaned && acceptedAvatarRecommendation) actionCleaned = "我换上了你推荐的头像。";
    if (!actionCleaned && declinedAvatarRecommendation) actionCleaned = "我想继续使用现在的头像。";
    if (!actionCleaned && characterRemarkForUser) actionCleaned = `以后我给你的备注就是“${characterRemarkForUser}”。`;

    // 2. Extract display-only status panel, then inner monologue
    const status = extractBracketBlock(actionCleaned, "状态栏");
    const mono = extractBracketBlock(status.cleaned, "内心");

    // 2.1. Collapse residual blank lines left by tag extraction
    const postCleaned = mono.cleaned.replace(/\n{3,}/g, "\n\n").trim();

    // 2.5. Merge [引用:...] with following reply text even if separated by newlines
    const mergedText = postCleaned.replace(/(\[引用[：:][^\]]+\])\s*\n+\s*/g, "$1");

    // 2.6. Collapse blank lines around [表情包:...] so stickers stay in the same segment as adjacent text
    const stickerMerged = mergedText
        .replace(/\n\n+(?=\[表情包[：:][^\]]+\])/g, "\n")
        .replace(/(\[表情包[：:][^\]]+\])\n\n+/g, "$1\n");

    // 3. Split by double newlines (placeholders still in place)
    const segments = stickerMerged.split(/\n\n+/).map(s => s.trim()).filter(Boolean);

    // 4. Parse each segment
    const parts: ParsedMessagePart[] = [];
    for (const seg of segments) {
        parseSegment(seg, parts);
    }
    if (meetingInvite.raw) {
        parts.push({
            content: meetingInvite.fields["标题"] || "线下见面邀请",
            mediaType: "meeting_invite",
            mediaData: {
                meetingInviteStatus: "pending",
                meetingInviteRaw: meetingInvite.raw,
                meetingInviteCharacterName: meetingInvite.fields["邀请人"],
                meetingInviteTitle: meetingInvite.fields["标题"],
                meetingInviteDescription: meetingInvite.fields["说明"],
                meetingInviteAcceptResponse: meetingInvite.fields["同意反应"],
                meetingInviteDeclineResponse: meetingInvite.fields["拒绝反应"],
            },
        });
    }

    // 5. Restore HTML block placeholders and keep unknown bracket protocols as plain text.
    //    Strip tool directives (获取指令/执行动作) from display content too: a
    //    directive-only segment would otherwise survive as a non-empty part, render
    //    as an empty bubble after the display layer strips it, and capture the inner
    //    monologue (which then has nowhere to attach). Stripping here makes such a
    //    part empty → filtered out → inner monologue lands on the first real reply.
    const cleaned = parts.map(p => {
        if (p.mediaType) return p;
        const display = stripGroupActivityProtocols(stripChatLiveStateTags(stripTextToolDirectives(restore(p.content))));
        return { ...p, content: display };
    }).filter(p => p.mediaType || !isInvisibleOrWhitespaceOnly(p.content));

    return {
        parts: cleaned,
        stateValues,
        freshStateValues: parsedSV.stateValues,
        statusPanel: restore(status.content),
        innerMonologue: restore(mono.content),
        characterRemarkForUser,
        lifeStatusUpdate,
        scheduleChangeProposal,
        locationShareUpdate,
        lifeCommitmentUpdate,
        calendarReminders: calendarReminders.length > 0 ? calendarReminders : undefined,
        accountProposals: accountProposals.length > 0 ? accountProposals : undefined,
        liveStateOps,
        groupChainOps: groupActivityParsed.chainOps.length > 0 ? groupActivityParsed.chainOps : undefined,
        groupPollOps: groupActivityParsed.pollOps.length > 0 ? groupActivityParsed.pollOps : undefined,
    };
}
