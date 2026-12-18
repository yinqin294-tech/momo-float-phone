"use client";

import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { CallSttWarningDialog, hideCallSttWarningPermanently, isCallSttWarningHidden } from "./call-stt-warning-dialog";
import { isAndroidBrowser } from "./voice-input-platform";
import {
    bindUserToAtlas,
    calculateMapLocationDistance,
    getUserBoundAtlasId,
    loadAllFacingAtlases,
    mapCharacterResidence,
    type FacingAtlas,
    type ResolvedMapLocation,
} from "@/lib/facing-map-storage";
import {
    listAtlasPlacesFlattened,
    resolveCharacterCurrentMapLocation,
    type FlattenedAtlasPlace,
} from "@/lib/facing-map-location";
import { getCharacterWorldGroup } from "@/lib/character-world-storage";
import { formatCnyInt, loadAccountHot } from "@/lib/account-storage";
import {
    getBankCardDisplayName,
    isPrivateStashCard,
    loadAccountFinanceHot,
    loadFinanceGlobalSettings,
} from "@/lib/finance-storage";

// ── Photo Input Modal ─────────────────────────────

interface PhotoInputModalProps {
    onSend: (description: string, imageDataUrl?: string) => void;
    onClose: () => void;
}

export function PhotoInputModal({ onSend, onClose }: PhotoInputModalProps) {
    const [desc, setDesc] = useState("");
    const [imageDataUrl, setImageDataUrl] = useState<string | null>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);

    const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
            setImageDataUrl(reader.result as string);
        };
        reader.readAsDataURL(file);
    };

    const canSend = !!imageDataUrl;

    return (
        <div className="modal-overlay" onClick={onClose}>
            <div
                onClick={e => e.stopPropagation()}
                className="modal-dialog"
            >
                <div className="ts-16 font-semibold text-center text-[var(--c-text)]">发送照片</div>
                <div
                    className="w-full rounded-xl flex items-center justify-center ui-placeholder-gradient overflow-hidden cursor-pointer relative"
                    style={{ minHeight: imageDataUrl ? "auto" : "120px" }}
                    onClick={() => fileInputRef.current?.click()}
                >
                    {imageDataUrl ? (
                        <img
                            src={imageDataUrl}
                            alt="preview"
                            className="w-full h-auto rounded-xl"
                            style={{ maxHeight: "240px", objectFit: "contain" }}
                        />
                    ) : (
                        <div className="flex flex-col items-center gap-2 py-6">
                            <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="var(--c-icon)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                <line x1="12" y1="5" x2="12" y2="19" />
                                <line x1="5" y1="12" x2="19" y2="12" />
                            </svg>
                            <span className="ts-12 text-[var(--c-icon)]">点击上传图片</span>
                        </div>
                    )}
                    <input
                        ref={fileInputRef}
                        type="file"
                        accept="image/*"
                        className="hidden"
                        onChange={handleFileChange}
                    />
                </div>
                <div className="flex gap-3 w-full">
                    <button
                        onClick={onClose}
                        className="ui-btn ui-btn-ghost ui-btn-bordered-ghost flex-1"
                    >取消</button>
                    <button
                        onClick={() => { if (canSend) onSend(desc.trim(), imageDataUrl!); }}
                        disabled={!canSend}
                        className="ui-btn ui-btn-success flex-1"
                    >发送</button>
                </div>
            </div>
        </div>
    );
}

// ── Red Packet Modal ─────────────────────────────

export type MoneyFundingSelection = {
    fundingSource: "wallet" | "bank_card";
    fromCardId?: string;
    cardPassword?: string;
    allowPrivateStash?: boolean;
};

interface RedPacketModalProps {
    mode: "red_packet" | "transfer";
    isGroup?: boolean;
    /** 当前操作用户的规范账户 ID（多用户隔离：只读该用户本人的零钱与银行卡） */
    senderAccountId?: string;
    onSend: (amount: number, label: string, count?: number, funding?: MoneyFundingSelection) => void;
    onClose: () => void;
}

export function RedPacketModal({ mode, isGroup, senderAccountId, onSend, onClose }: RedPacketModalProps) {
    const [amount, setAmount] = useState("");
    const [label, setLabel] = useState("");
    const [count, setCount] = useState("1");
    const [fundingKey, setFundingKey] = useState<string>("wallet");
    const [stashPwd, setStashPwd] = useState("");

    const isRedPacket = mode === "red_packet";
    const title = isRedPacket ? "发红包" : "转账";
    const defaultLabel = isRedPacket ? "恭喜发财，大吉大利" : "";
    const color = isRedPacket ? "var(--c-redpacket)" : "var(--c-transfer)";

    const largeThreshold = useMemo(() => loadFinanceGlobalSettings().largeTransferThreshold || 5000, []);
    const walletCash = useMemo(() => (senderAccountId ? (loadAccountHot(senderAccountId)?.cash ?? 0) : 0), [senderAccountId]);
    const bankCards = useMemo(() => (senderAccountId ? loadAccountFinanceHot(senderAccountId).bankCards : []), [senderAccountId]);
    const normalCards = useMemo(() => bankCards.filter(c => !isPrivateStashCard(c)), [bankCards]);
    const privateCards = useMemo(() => bankCards.filter(c => isPrivateStashCard(c)), [bankCards]);

    const parsedNum = Math.round(parseFloat(amount) || 0);
    const exceedsLargeThreshold = !isRedPacket && parsedNum > largeThreshold;
    const selectedCard = fundingKey.startsWith("card:")
        ? bankCards.find(c => c.id === fundingKey.slice(5))
        : undefined;
    const isSelectedPrivate = Boolean(selectedCard && isPrivateStashCard(selectedCard));

    // 大额转账超阈值时自动引导切至可用普通银行卡（绝不自动推荐私房卡）
    useEffect(() => {
        if (exceedsLargeThreshold && fundingKey === "wallet" && normalCards.length > 0) {
            setFundingKey(`card:${normalCards[0].id}`);
        }
    }, [exceedsLargeThreshold, fundingKey, normalCards]);

    const canSubmit = parsedNum > 0
        && !(exceedsLargeThreshold && fundingKey === "wallet")
        && (!isSelectedPrivate || stashPwd.replace(/\D/g, "").length === 6);

    const handleSend = () => {
        if (!canSubmit) return;
        const cnt = isRedPacket ? (isGroup ? Math.max(1, parseInt(count, 10) || 1) : 1) : undefined;
        const funding: MoneyFundingSelection = selectedCard
            ? {
                fundingSource: "bank_card",
                fromCardId: selectedCard.id,
                ...(isSelectedPrivate ? { allowPrivateStash: true, cardPassword: stashPwd.replace(/\D/g, "") } : {}),
            }
            : { fundingSource: "wallet" };
        onSend(parsedNum, label.trim() || defaultLabel, cnt, funding);
    };

    return (
        <div className="modal-overlay" onClick={onClose}>
            <div
                onClick={e => e.stopPropagation()}
                className="w-[316px] max-w-[92vw] bg-[var(--c-card)] rounded-2xl overflow-hidden"
            >
                <div
                    className="p-4 flex flex-col items-center gap-1.5"
                    style={{ background: color }}
                >
                    <div className="ts-26">{isRedPacket ? "🧧" : "💰"}</div>
                    <div className="text-white ts-16 font-semibold">{title}</div>
                </div>
                <div className="p-4 flex flex-col gap-3">
                    <div>
                        <div className="ts-12 text-[var(--c-icon)] mb-1">金额</div>
                        <div className="flex items-center gap-2">
                            <span className="ts-24 font-bold" style={{ color }}>¥</span>
                            <input
                                value={amount}
                                onChange={e => setAmount(e.target.value.replace(/[^0-9.]/g, ""))}
                                placeholder="0"
                                type="text"
                                inputMode="decimal"
                                className="flex-1 py-1.5 border-none ts-26 font-bold outline-none text-center bg-transparent"
                                style={{ borderBottom: `2px solid ${color}` }}
                            />
                        </div>
                    </div>

                    {senderAccountId && (
                        <div className="flex flex-col gap-1.5">
                            <div className="ts-12 text-[var(--c-icon)]">资金来源</div>
                            <select
                                value={fundingKey}
                                onChange={e => {
                                    setFundingKey(e.target.value);
                                    setStashPwd("");
                                }}
                                className="ui-input w-full ts-12"
                            >
                                <option value="wallet" disabled={exceedsLargeThreshold}>
                                    钱包零钱（余额 {formatCnyInt(walletCash)}）{exceedsLargeThreshold ? " - 超限不可用" : ""}
                                </option>
                                {normalCards.map(c => (
                                    <option key={c.id} value={`card:${c.id}`}>
                                        {getBankCardDisplayName(c)} · {formatCnyInt(c.demandBalance)}
                                    </option>
                                ))}
                                {privateCards.map(c => (
                                    <option key={c.id} value={`card:${c.id}`}>
                                        🔒 私房卡·{getBankCardDisplayName(c)} · {formatCnyInt(c.demandBalance)}
                                    </option>
                                ))}
                            </select>
                            {exceedsLargeThreshold && (
                                <div className="ts-11 text-[var(--c-danger)] leading-snug">
                                    单笔超过 {formatCnyInt(largeThreshold)} 须走银行卡渠道
                                    {normalCards.length === 0 ? "（当前暂无普通银行卡，请先在银行开通）" : "，已为您切换银行卡。"}
                                </div>
                            )}
                            {isSelectedPrivate && (
                                <input
                                    type="password"
                                    inputMode="numeric"
                                    maxLength={6}
                                    value={stashPwd}
                                    onChange={e => setStashPwd(e.target.value.replace(/\D/g, "").slice(0, 6))}
                                    placeholder="动用私房卡需输入 6 位卡密码"
                                    className="ui-input w-full ts-12"
                                />
                            )}
                        </div>
                    )}

                    {isRedPacket && isGroup && (
                        <div>
                            <div className="ts-12 text-[var(--c-icon)] mb-1">个数</div>
                            <input
                                value={count}
                                onChange={e => setCount(e.target.value.replace(/[^0-9]/g, ""))}
                                placeholder="1"
                                type="text"
                                inputMode="numeric"
                                className="ui-input w-full"
                            />
                        </div>
                    )}
                    <div>
                        <div className="ts-12 text-[var(--c-icon)] mb-1">
                            {isRedPacket ? "留言" : "备注"}
                        </div>
                        <input
                            value={label}
                            onChange={e => setLabel(e.target.value)}
                            placeholder={defaultLabel || "添加备注"}
                            className="ui-input w-full"
                        />
                    </div>
                    <div className="flex gap-3 mt-1">
                        <button
                            onClick={onClose}
                            className="ui-btn ui-btn-ghost ui-btn-bordered-ghost flex-1"
                        >取消</button>
                        <button
                            onClick={handleSend}
                            disabled={!canSubmit}
                            className="flex-1 py-2.5 rounded-lg border-none text-white ts-14 font-semibold"
                            style={{
                                background: canSubmit ? color : "var(--c-icon)",
                                cursor: canSubmit ? "pointer" : "default",
                            }}
                        >{isRedPacket ? "塞入红包" : "确认转账"}</button>
                    </div>
                </div>
            </div>
        </div>
    );
}

// ── Location Input Modal ─────────────────────────────

export interface LocationSendPayload {
    label: string;
    explicit?: Partial<ResolvedMapLocation>;
}

interface LocationInputModalProps {
    characterId?: string;
    characterName?: string;
    identityId?: string | null;
    isGroup?: boolean;
    onSend: (payload: LocationSendPayload) => void;
    onClose: () => void;
}

export function LocationInputModal({ characterId, characterName, identityId, isGroup, onSend, onClose }: LocationInputModalProps) {
    const [atlases] = useState<FacingAtlas[]>(() => loadAllFacingAtlases());
    const [boundAtlasId, setBoundAtlasId] = useState<string | undefined>(() => getUserBoundAtlasId(identityId));
    const [selectedAtlasId, setSelectedAtlasId] = useState<string>(() => {
        const bound = getUserBoundAtlasId(identityId);
        if (bound && atlases.some(a => a.id === bound)) return bound;
        if (characterId) {
            const worldId = mapCharacterResidence(characterId) ?? getCharacterWorldGroup(characterId)?.id ?? characterId;
            const charAtlas = atlases.find(a => a.worldId === worldId && !a.isForeign) ?? atlases.find(a => a.worldId === worldId);
            if (charAtlas) return charAtlas.id;
        }
        return atlases[0]?.id ?? "";
    });
    const [searchText, setSearchText] = useState("");
    const [selectedItem, setSelectedItem] = useState<FlattenedAtlasPlace | null>(null);
    const [customLoc, setCustomLoc] = useState("");
    const [bindingBusy, setBindingBusy] = useState(false);

    const activeAtlas = useMemo(
        () => atlases.find(a => a.id === selectedAtlasId) ?? atlases[0],
        [atlases, selectedAtlasId],
    );

    const counterpartLoc = useMemo(
        () => (!isGroup && characterId ? resolveCharacterCurrentMapLocation(characterId) : null),
        [characterId, isGroup],
    );

    const flattenedPlaces = useMemo(
        () => (activeAtlas ? listAtlasPlacesFlattened(activeAtlas) : []),
        [activeAtlas],
    );

    const filteredPlaces = useMemo(() => {
        const q = searchText.trim().toLowerCase();
        if (!q) return flattenedPlaces;
        return flattenedPlaces.filter(item =>
            item.place.name.toLowerCase().includes(q)
            || item.fullPath.toLowerCase().includes(q)
            || (item.place.district || "").toLowerCase().includes(q)
            || (item.place.address || "").toLowerCase().includes(q),
        );
    }, [flattenedPlaces, searchText]);

    const selectedResolved: ResolvedMapLocation | null = useMemo(() => {
        if (!selectedItem) return null;
        return {
            atlasId: selectedItem.atlas.id,
            atlasName: selectedItem.atlas.name,
            pageId: selectedItem.page.id,
            placeId: selectedItem.place.id,
            name: selectedItem.place.name,
            x: selectedItem.place.x,
            y: selectedItem.place.y,
            country: selectedItem.place.country ?? selectedItem.atlas.country,
            city: selectedItem.place.city ?? selectedItem.atlas.city,
            district: selectedItem.place.district,
            address: selectedItem.place.address,
            isInterior: selectedItem.isInterior,
            scaleMetersPer1000: selectedItem.scaleMetersPer1000,
        };
    }, [selectedItem]);

    const previewDistance = useMemo(() => {
        if (!selectedResolved || !counterpartLoc) return null;
        return calculateMapLocationDistance(selectedResolved, counterpartLoc);
    }, [selectedResolved, counterpartLoc]);

    const handleBindActiveAtlas = async () => {
        if (!activeAtlas || bindingBusy) return;
        setBindingBusy(true);
        try {
            await bindUserToAtlas(activeAtlas.id, identityId);
            setBoundAtlasId(activeAtlas.id);
        } finally {
            setBindingBusy(false);
        }
    };

    const effectiveLabel = (selectedItem ? selectedItem.place.name : customLoc.trim()) || searchText.trim();
    const canSend = Boolean(effectiveLabel);

    const handleSubmit = () => {
        if (!canSend) return;
        if (selectedItem && selectedResolved) {
            onSend({ label: selectedItem.place.name, explicit: selectedResolved });
        } else {
            onSend({ label: effectiveLabel });
        }
    };

    const previewPoints = activeAtlas?.pages[0]?.places ?? [];
    const activePoint = selectedItem ? { x: selectedItem.place.x, y: selectedItem.place.y } : null;
    const sameRootCounterpart = counterpartLoc && activeAtlas && counterpartLoc.atlasId === activeAtlas.id && typeof counterpartLoc.x === "number" && typeof counterpartLoc.y === "number"
        ? { x: counterpartLoc.x, y: counterpartLoc.y }
        : null;

    return (
        <div className="modal-overlay" onClick={onClose}>
            <div
                onClick={e => e.stopPropagation()}
                className="modal-dialog"
                style={{ width: "min(360px, 92vw)", maxHeight: "82dvh", overflow: "hidden", display: "flex", flexDirection: "column" }}
            >
                <div className="ts-16 font-semibold text-center text-[var(--c-text)]">分享位置</div>

                {/* 微缩地图预览 + 实时距离提示 */}
                <div
                    className="w-full h-[112px] rounded-xl flex items-center justify-center relative ui-map-gradient overflow-hidden shrink-0"
                >
                    <div className="ui-map-grid" />
                    {activeAtlas ? (
                        <svg viewBox="0 0 1000 1000" preserveAspectRatio="xMidYMid slice" className="absolute inset-0 w-full h-full">
                            {previewPoints.map(pt => (
                                <circle
                                    key={pt.id}
                                    cx={Math.max(40, Math.min(960, pt.x))}
                                    cy={Math.max(40, Math.min(960, pt.y))}
                                    r={selectedItem?.place.id === pt.id ? 26 : 14}
                                    fill={selectedItem?.place.id === pt.id ? "#e05246" : "#4b7b5d"}
                                    opacity={selectedItem?.place.id === pt.id ? 0.95 : 0.45}
                                    stroke="#ffffff"
                                    strokeWidth={8}
                                />
                            ))}
                            {sameRootCounterpart && activePoint && (
                                <line
                                    x1={sameRootCounterpart.x}
                                    y1={sameRootCounterpart.y}
                                    x2={activePoint.x}
                                    y2={activePoint.y}
                                    stroke="#2d74b8"
                                    strokeWidth={10}
                                    strokeDasharray="24 18"
                                    opacity={0.8}
                                />
                            )}
                            {sameRootCounterpart && (
                                <circle
                                    cx={Math.max(40, Math.min(960, sameRootCounterpart.x))}
                                    cy={Math.max(40, Math.min(960, sameRootCounterpart.y))}
                                    r={24}
                                    fill="#2d74b8"
                                    stroke="#ffffff"
                                    strokeWidth={10}
                                />
                            )}
                        </svg>
                    ) : (
                        <div className="text-4xl relative z-1">📍</div>
                    )}
                    <div
                        className="absolute bottom-2 left-2 right-2 flex items-center justify-between gap-2 px-2.5 py-1 rounded-lg text-[11px]"
                        style={{ background: "rgba(255,255,255,0.88)", color: "#2b3b30", backdropFilter: "blur(6px)" }}
                    >
                        <span className="truncate font-medium">
                            {selectedItem
                                ? `📍 ${selectedItem.place.name} (${Math.round(selectedItem.place.x)}, ${Math.round(selectedItem.place.y)})`
                                : (counterpartLoc ? `${characterName || "对方"}当前在：${counterpartLoc.name}` : "选择地图坐标或输入地点")}
                        </span>
                        {previewDistance && previewDistance.meters >= 0 && (
                            <span className="shrink-0 font-semibold" style={{ color: "#246642" }}>
                                距{characterName || "对方"} {previewDistance.text}
                            </span>
                        )}
                    </div>
                </div>

                {/* 面对面地图选择与用户绑定控制 */}
                {atlases.length > 0 && (
                    <div className="w-full flex flex-col gap-2 shrink-0">
                        <div className="flex items-center gap-2 w-full">
                            <select
                                aria-label="选择面对面地图"
                                value={activeAtlas?.id ?? ""}
                                onChange={e => {
                                    setSelectedAtlasId(e.target.value);
                                    setSelectedItem(null);
                                }}
                                className="ui-input flex-1 text-[12px] py-1.5"
                            >
                                {atlases.map(item => (
                                    <option key={item.id} value={item.id}>
                                        {boundAtlasId === item.id ? "★ " : ""}{item.isForeign ? "✈️ " : ""}{item.name}（{item.pages.reduce((s, p) => s + p.places.length, 0)}点）
                                    </option>
                                ))}
                            </select>
                            <button
                                type="button"
                                disabled={!activeAtlas || bindingBusy || boundAtlasId === activeAtlas.id}
                                onClick={() => void handleBindActiveAtlas()}
                                className="px-2.5 py-1.5 rounded-lg text-[11px] font-medium shrink-0 border"
                                style={{
                                    borderColor: boundAtlasId === activeAtlas?.id ? "var(--c-success)" : "var(--c-border, rgba(128,128,128,0.25))",
                                    background: boundAtlasId === activeAtlas?.id ? "rgba(7,193,96,0.12)" : "var(--c-input)",
                                    color: boundAtlasId === activeAtlas?.id ? "var(--c-success)" : "var(--c-text)",
                                    cursor: boundAtlasId === activeAtlas?.id ? "default" : "pointer",
                                }}
                            >
                                {boundAtlasId === activeAtlas?.id ? "已绑定" : "绑定此地图"}
                            </button>
                        </div>

                        <input
                            value={searchText}
                            onChange={e => {
                                setSearchText(e.target.value);
                                if (selectedItem && e.target.value.trim() && !selectedItem.place.name.includes(e.target.value.trim())) {
                                    setSelectedItem(null);
                                }
                            }}
                            placeholder={`搜索「${activeAtlas?.name || "地图"}」全部地点坐标...`}
                            className="ui-input w-full text-[13px]"
                        />

                        {/* 地图全部地点与坐标点选列表 */}
                        <div
                            className="w-full overflow-y-auto rounded-xl border flex flex-col gap-1 p-1.5"
                            style={{ maxHeight: "190px", borderColor: "var(--c-border, rgba(128,128,128,0.2))", background: "var(--c-bg, rgba(128,128,128,0.05))" }}
                        >
                            {filteredPlaces.length > 0 ? filteredPlaces.map(item => {
                                const isActive = selectedItem?.place.id === item.place.id && selectedItem?.page.id === item.page.id;
                                const dist = counterpartLoc ? calculateMapLocationDistance({
                                    atlasId: item.atlas.id,
                                    atlasName: item.atlas.name,
                                    pageId: item.page.id,
                                    placeId: item.place.id,
                                    name: item.place.name,
                                    x: item.place.x,
                                    y: item.place.y,
                                    country: item.place.country ?? item.atlas.country,
                                    city: item.place.city ?? item.atlas.city,
                                    district: item.place.district,
                                    address: item.place.address,
                                    isInterior: item.isInterior,
                                    scaleMetersPer1000: item.scaleMetersPer1000,
                                }, counterpartLoc) : null;
                                return (
                                    <button
                                        key={`${item.page.id}:${item.place.id}`}
                                        type="button"
                                        onClick={() => {
                                            setSelectedItem(item);
                                            setCustomLoc("");
                                        }}
                                        className="w-full text-left px-2.5 py-2 rounded-lg flex items-center justify-between gap-2 transition-colors"
                                        style={{
                                            background: isActive ? "rgba(7,193,96,0.14)" : "var(--c-card)",
                                            border: isActive ? "1px solid var(--c-success)" : "1px solid transparent",
                                            cursor: "pointer",
                                        }}
                                    >
                                        <div className="min-w-0 flex-1">
                                            <div className="ts-13 font-medium text-[var(--c-text)] truncate">
                                                {item.isInterior ? "↳ " : "📍 "}{item.place.name}
                                            </div>
                                            <div className="text-[11px] text-[var(--c-icon)] truncate">
                                                {[item.isInterior ? item.fullPath : item.place.district, item.place.address, `(${Math.round(item.place.x)}, ${Math.round(item.place.y)})`].filter(Boolean).join(" · ")}
                                            </div>
                                        </div>
                                        {dist && dist.meters >= 0 && (
                                            <span className="text-[11px] font-medium shrink-0" style={{ color: dist.samePlace ? "var(--c-success)" : "var(--c-icon)" }}>
                                                {dist.text}
                                            </span>
                                        )}
                                    </button>
                                );
                            }) : (
                                <div className="text-center py-4 text-[12px] text-[var(--c-icon)]">
                                    暂无匹配地点，可在下方直接输入自定义位置发送
                                </div>
                            )}
                        </div>
                    </div>
                )}

                {/* 自定义地点输入兜底 */}
                <input
                    value={customLoc}
                    onChange={e => {
                        setCustomLoc(e.target.value);
                        if (e.target.value.trim()) setSelectedItem(null);
                    }}
                    placeholder={atlases.length ? "或直接输入自定义地点名（自动匹配/落点算距离）..." : "输入地点名称..."}
                    className="ui-input w-full shrink-0"
                    onKeyDown={e => { if (e.key === "Enter" && canSend) handleSubmit(); }}
                />

                <div className="flex gap-3 w-full shrink-0">
                    <button
                        onClick={onClose}
                        className="ui-btn ui-btn-ghost ui-btn-bordered-ghost flex-1"
                    >取消</button>
                    <button
                        onClick={handleSubmit}
                        disabled={!canSend}
                        className="ui-btn ui-btn-success flex-1"
                    >{selectedItem ? "发送地图位置" : "发送"}</button>
                </div>
            </div>
        </div>
    );
}

// ── Text Photo Modal ─────────────────────────────

interface TextPhotoModalProps {
    onSend: (text: string) => void;
    onClose: () => void;
}

export function TextPhotoModal({ onSend, onClose }: TextPhotoModalProps) {
    const [text, setText] = useState("");

    return (
        <div className="modal-overlay" onClick={onClose}>
            <div onClick={e => e.stopPropagation()} className="modal-dialog">
                <div className="ts-16 font-semibold text-center text-[var(--c-text)]">文字图片</div>
                <div className="w-full h-[100px] rounded-xl flex items-center justify-center ui-placeholder-gradient">
                    <span className="ts-13 text-[var(--c-text)] opacity-60 px-4 text-center leading-relaxed">
                        {text.trim() || "输入文字，生成图片"}
                    </span>
                </div>
                <textarea
                    value={text}
                    onChange={e => setText(e.target.value)}
                    placeholder="描述图片内容..."
                    className="ui-input w-full"
                    rows={3}
                    style={{ resize: "none" }}
                />
                <div className="flex gap-3 w-full">
                    <button onClick={onClose} className="ui-btn ui-btn-ghost ui-btn-bordered-ghost flex-1">取消</button>
                    <button
                        onClick={() => { if (text.trim()) onSend(text.trim()); }}
                        disabled={!text.trim()}
                        className="ui-btn ui-btn-success flex-1"
                    >发送</button>
                </div>
            </div>
        </div>
    );
}

// ── System Instruction Modal ─────────────────────────────

interface SystemInstructionModalProps {
    onSend: (text: string) => void;
    onClose: () => void;
}

export function SystemInstructionModal({ onSend, onClose }: SystemInstructionModalProps) {
    const [text, setText] = useState("");
    const trimmed = text.trim();

    const submit = () => {
        if (!trimmed) return;
        onSend(trimmed);
    };

    return (
        <div className="modal-overlay" onClick={onClose}>
            <div onClick={e => e.stopPropagation()} className="modal-dialog">
                <div className="ts-16 font-semibold text-center text-[var(--c-text)]">系统指令注入</div>
                <label className="w-full flex flex-col gap-2">
                    <span className="menu-label">指令内容</span>
                    <textarea
                        value={text}
                        onChange={e => setText(e.target.value)}
                        onKeyDown={e => {
                            if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                                e.preventDefault();
                                submit();
                            }
                        }}
                        aria-label="系统指令内容"
                        className="ui-input w-full min-h-[160px]"
                        rows={6}
                        style={{ resize: "vertical" }}
                    />
                </label>
                <div className="flex gap-3 w-full">
                    <button onClick={onClose} className="ui-btn ui-btn-ghost ui-btn-bordered-ghost flex-1">取消</button>
                    <button
                        onClick={submit}
                        disabled={!trimmed}
                        className="ui-btn ui-btn-primary flex-1"
                    >注入</button>
                </div>
            </div>
        </div>
    );
}

// ── Voice Record Modal ─────────────────────────────

interface VoiceRecordModalProps {
    characterId: string;
    onSend: (text: string, audioDataUrl?: string) => void;
    onClose: () => void;
}

export function VoiceRecordModal({ characterId, onSend, onClose }: VoiceRecordModalProps) {
    const androidTextInputOnlyRef = useRef(isAndroidBrowser());
    const androidTextInputOnly = androidTextInputOnlyRef.current;
    const [state, setState] = useState<"idle" | "recording" | "processing" | "done">("idle");
    const [inputMode, setInputMode] = useState<"voice" | "text">(() => androidTextInputOnly ? "text" : "voice");
    const [interim, setInterim] = useState("");
    const [finalText, setFinalText] = useState("");
    const [manualText, setManualText] = useState("");
    const [audioDataUrl, setAudioDataUrl] = useState<string | null>(null);
    const [showSttWarning, setShowSttWarning] = useState(false);
    const sttRef = useRef<{ stop: () => void; abort: () => void } | null>(null);
    const recorderRef = useRef<MediaRecorder | null>(null);
    const chunksRef = useRef<Blob[]>([]);
    const streamRef = useRef<MediaStream | null>(null);
    const gotFinalRef = useRef(false);

    const showSttCompatibilityWarning = useCallback(() => {
        if (androidTextInputOnly) {
            setInputMode("text");
            return;
        }
        if (isCallSttWarningHidden()) {
            setInputMode("text");
            return;
        }
        setShowSttWarning(true);
    }, [androidTextInputOnly]);

    const handleNeverShowSttWarning = useCallback(() => {
        hideCallSttWarningPermanently();
        setShowSttWarning(false);
        setInputMode("text");
    }, []);

    const startRecording = useCallback(async () => {
        if (androidTextInputOnly) {
            setInputMode("text");
            return;
        }
        setState("idle");
        setInterim("");
        setFinalText("");
        setAudioDataUrl(null);
        chunksRef.current = [];
        gotFinalRef.current = false;

        // Start STT (browser Web Speech API) before opening the mic. Unsupported
        // Android browsers should show the fallback prompt without flashing recording UI.
        const { createSTTSession } = await import("@/lib/stt-service");
        const stt = createSTTSession({
            onInterim: (t) => setInterim(t),
            onFinal: (t) => { gotFinalRef.current = true; setFinalText(t); setState("done"); recorderRef.current?.stop(); },
            onError: (e) => { setInterim(e); setState("idle"); recorderRef.current?.stop(); showSttCompatibilityWarning(); },
            onEnd: () => { if (!gotFinalRef.current) { setState("idle"); recorderRef.current?.stop(); } },
            onNoSpeech: () => { setInterim("未检测到语音"); setState("idle"); recorderRef.current?.stop(); showSttCompatibilityWarning(); },
        }, "zh-CN");

        if (!stt.isSupported) {
            showSttCompatibilityWarning();
            return;
        }

        if (!navigator.mediaDevices?.getUserMedia) {
            setInterim("无法访问麦克风");
            showSttCompatibilityWarning();
            return;
        }

        let stream: MediaStream | null = null;
        try {
            stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        } catch {
            setInterim("无法访问麦克风");
            showSttCompatibilityWarning();
            return;
        }
        streamRef.current = stream;

        // Start recorder
        const recorder = new MediaRecorder(stream, { mimeType: MediaRecorder.isTypeSupported("audio/webm;codecs=opus") ? "audio/webm;codecs=opus" : "audio/webm" });
        recorderRef.current = recorder;
        recorder.ondataavailable = (e) => { if (e.data.size > 0) chunksRef.current.push(e.data); };
        recorder.onstop = () => {
            stream!.getTracks().forEach(t => t.stop());
            if (chunksRef.current.length > 0) {
                const blob = new Blob(chunksRef.current, { type: "audio/webm" });
                const reader = new FileReader();
                reader.onload = () => setAudioDataUrl(reader.result as string);
                reader.readAsDataURL(blob);
            }
        };
        recorder.start();

        sttRef.current = stt;
        setState("recording");
        setInterim("🎙️ 正在听...");
        stt.start();
    }, [androidTextInputOnly, characterId, showSttCompatibilityWarning]);

    const stopRecording = () => {
        sttRef.current?.stop();
        recorderRef.current?.stop();
        setState("processing");
        setInterim("识别中...");
    };

    useEffect(() => () => { sttRef.current?.abort(); recorderRef.current?.stop(); streamRef.current?.getTracks().forEach(t => t.stop()); }, []);

    const switchInputMode = () => {
        if (androidTextInputOnly) {
            setInputMode("text");
            return;
        }
        if (inputMode === "voice") {
            sttRef.current?.abort();
            if (recorderRef.current && recorderRef.current.state !== "inactive") {
                recorderRef.current.stop();
            }
            streamRef.current?.getTracks().forEach(t => t.stop());
            setState("idle");
            setInterim("");
            setInputMode("text");
        } else {
            setInputMode("voice");
        }
    };

    const canSend = inputMode === "text" ? !!manualText.trim() : state === "done" && !!finalText.trim();

    return (
        <div className="modal-overlay" onClick={onClose}>
            <div onClick={e => e.stopPropagation()} className="modal-dialog relative">
                {!androidTextInputOnly && (
                    <button
                        type="button"
                        className="voice-input-mode-toggle"
                        onClick={switchInputMode}
                        aria-label={inputMode === "voice" ? "切换到文字输入" : "切换到语音输入"}
                        title={inputMode === "voice" ? "文字输入" : "语音输入"}
                    >
                        {inputMode === "voice" ? "Aa" : (
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                                <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                                <line x1="12" y1="19" x2="12" y2="22" />
                            </svg>
                        )}
                    </button>
                )}
                <div className="ts-16 font-semibold text-center text-[var(--c-text)]">语音消息</div>
                <div className="w-full min-h-[80px] flex flex-col items-center justify-center gap-3 py-4">
                    {inputMode === "text" ? (
                        <textarea
                            value={manualText}
                            onChange={e => setManualText(e.target.value)}
                            className="voice-text-mode-input"
                            placeholder="输入语音条内容..."
                            rows={3}
                        />
                    ) : state === "idle" && (
                        <button onClick={startRecording} className="w-[64px] h-[64px] rounded-full bg-[var(--c-success)] flex items-center justify-center">
                            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" /><path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                            </svg>
                        </button>
                    )}
                    {state === "recording" && (
                        <button onClick={stopRecording} className="w-[64px] h-[64px] rounded-full bg-[var(--c-danger)] flex items-center justify-center" style={{ animation: "voicecall-pulse 1.5s ease-in-out infinite" }}>
                            <svg width="24" height="24" viewBox="0 0 24 24" fill="white"><rect x="6" y="6" width="12" height="12" rx="2" /></svg>
                        </button>
                    )}
                    {state === "processing" && (
                        <div className="w-[64px] h-[64px] rounded-full bg-[var(--c-input)] flex items-center justify-center">
                            <svg width="24" height="24" viewBox="0 0 24 24" className="animate-spin" fill="none" stroke="var(--c-icon)" strokeWidth="2"><path d="M12 2a10 10 0 0 1 10 10" strokeLinecap="round" /></svg>
                        </div>
                    )}
                    {state === "done" && (
                        <div className="ts-14 text-[var(--c-text)] text-center px-4 leading-relaxed">{finalText}</div>
                    )}
                    {(state === "recording" || state === "processing") && (
                        <span className="ts-13 text-[var(--c-icon)]">{interim || "点击停止录音"}</span>
                    )}
                </div>
                <div className="flex gap-3 w-full">
                    <button onClick={onClose} className="ui-btn ui-btn-ghost ui-btn-bordered-ghost flex-1">取消</button>
                    <button
                        onClick={() => {
                            if (!canSend) return;
                            if (inputMode === "text") onSend(manualText.trim());
                            else onSend(finalText.trim(), audioDataUrl || undefined);
                        }}
                        disabled={!canSend}
                        className="ui-btn ui-btn-success flex-1"
                    >发送</button>
                </div>
                {!androidTextInputOnly && showSttWarning && (
                    <CallSttWarningDialog
                        title="语音消息提示"
                        message="当前浏览器可能不支持语音识别、系统麦克风权限未开启，或麦克风没有输入。你可以点击右上角 Aa，改用文字输入来发送语音条内容。"
                        onClose={() => setShowSttWarning(false)}
                        onNeverShow={handleNeverShowSttWarning}
                    />
                )}
            </div>
        </div>
    );
}

// ── 电子借条发送弹窗（聊天面板内：向对方借 / 借给对方，支持 0 利率免息） ──
export function IouInputModal({
    characterName,
    onSend,
    onClose,
}: {
    characterName: string;
    onSend: (payload: {
        direction: "borrow" | "lend";
        amount: number;
        termDays: number;
        annualRate: number;
        repaymentMode: "lump_sum" | "monthly";
        note: string;
    }) => void;
    onClose: () => void;
}) {
    const [direction, setDirection] = useState<"borrow" | "lend">("lend");
    const [amountText, setAmountText] = useState("1000");
    const [termDaysText, setTermDaysText] = useState("30");
    const [ratePctText, setRatePctText] = useState("0");
    const [repaymentMode, setRepaymentMode] = useState<"lump_sum" | "monthly">("lump_sum");
    const [note, setNote] = useState("");
    const [error, setError] = useState<string | null>(null);

    const handleSubmit = () => {
        const amount = Math.round(Number(amountText));
        if (!Number.isFinite(amount) || amount <= 0) {
            setError("金额必须是正整数");
            return;
        }
        const termDays = Math.max(1, Math.min(1095, Math.round(Number(termDaysText) || 30)));
        const annualRate = Math.max(0, Math.min(0.24, (Number(ratePctText) || 0) / 100));
        onSend({
            direction,
            amount,
            termDays,
            annualRate,
            repaymentMode,
            note: note.trim() || "日常周转借条",
        });
    };

    return (
        <div className="modal-overlay" data-ui="modal" onClick={onClose}>
            <div className="modal-dialog !max-w-[336px] !gap-3" data-ui="modal-dialog" onClick={e => e.stopPropagation()}>
                <div className="ts-16 font-semibold text-center text-[var(--c-text-title)]">发起电子借条</div>
                <div className="grid grid-cols-2 gap-2 w-full">
                    {([
                        ["lend", `我借给${characterName}`],
                        ["borrow", `我向${characterName}借`],
                    ] as const).map(([dir, label]) => (
                        <button
                            key={dir}
                            type="button"
                            onClick={() => setDirection(dir)}
                            className="py-2 px-2 rounded-xl ts-12 font-semibold truncate"
                            style={{
                                background: direction === dir ? "var(--c-icon-active)" : "var(--c-input)",
                                color: direction === dir ? "#fff" : "var(--c-text-title)",
                            }}
                        >
                            {label}
                        </button>
                    ))}
                </div>

                <div className="grid grid-cols-3 gap-2 w-full">
                    <label className="flex flex-col gap-1">
                        <span className="ts-11 text-[var(--c-icon)]">金额(元)</span>
                        <input
                            type="number"
                            min={1}
                            step={1}
                            value={amountText}
                            onChange={e => { setAmountText(e.target.value); setError(null); }}
                            className="ui-input !px-2.5 !py-2 ts-13 font-semibold"
                        />
                    </label>
                    <label className="flex flex-col gap-1">
                        <span className="ts-11 text-[var(--c-icon)]">期限(天)</span>
                        <input
                            type="number"
                            min={1}
                            max={1095}
                            value={termDaysText}
                            onChange={e => setTermDaysText(e.target.value)}
                            className="ui-input !px-2.5 !py-2 ts-13"
                        />
                    </label>
                    <label className="flex flex-col gap-1">
                        <span className="ts-11 text-[var(--c-icon)]">年化%(0免息)</span>
                        <input
                            type="number"
                            min={0}
                            max={24}
                            step={0.5}
                            value={ratePctText}
                            onChange={e => setRatePctText(e.target.value)}
                            className="ui-input !px-2.5 !py-2 ts-13"
                        />
                    </label>
                </div>

                <div className="grid grid-cols-2 gap-2 w-full">
                    <select
                        value={repaymentMode}
                        onChange={e => setRepaymentMode(e.target.value as "lump_sum" | "monthly")}
                        className="ui-input !px-2.5 !py-2 ts-12"
                    >
                        <option value="lump_sum">到期一次还清</option>
                        <option value="monthly">按月分期还款</option>
                    </select>
                    <input
                        type="text"
                        value={note}
                        onChange={e => setNote(e.target.value)}
                        maxLength={32}
                        placeholder="事由（如：周转）"
                        className="ui-input !px-2.5 !py-2 ts-12"
                    />
                </div>

                {error ? <div className="ts-12 text-[var(--c-danger)] w-full">{error}</div> : null}

                <div className="flex gap-3 w-full pt-1">
                    <button type="button" onClick={onClose} className="ui-btn ui-btn-ghost ui-btn-bordered-ghost flex-1">取消</button>
                    <button type="button" onClick={handleSubmit} className="ui-btn ui-btn-primary flex-1">发送借条</button>
                </div>
            </div>
        </div>
    );
}
