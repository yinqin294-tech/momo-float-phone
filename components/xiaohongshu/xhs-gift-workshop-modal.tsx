"use client";

import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import {
  Check,
  Eye,
  EyeOff,
  Gift,
  ImagePlus,
  Loader2,
  Pencil,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";

import { getChatImageFromIndexedDB } from "@/lib/chat-asset-storage";
import { compressAndSaveXhsImage } from "@/lib/xiaohongshu-media";
import {
  XHS_COINS_PER_CNY,
  XHS_GIFT_CATEGORIES,
  deleteCustomXhsGift,
  getEffectiveXhsGifts,
  hasAnyXhsGiftOverrides,
  isBuiltinXhsGiftModified,
  resetAllXhsGiftOverrides,
  resetSingleBuiltinXhsGift,
  toggleXhsGiftHidden,
  upsertXhsGiftOverride,
} from "@/lib/xiaohongshu-economy";
import { loadXhsEconomyBucket } from "@/lib/xiaohongshu-v2-storage";
import type {
  XhsEconomyBucket,
  XhsGiftCategory,
  XhsGiftDefinition,
  XhsGiftEffectTier,
} from "@/lib/xiaohongshu-v2-types";

// 模块级自定义礼物图片缓存（避免切换分组/反复开窗重复读 IndexedDB）
const giftAssetUrlCache = new Map<string, string>();

/** 解析礼物列表中所有本地上传图片（IndexedDB assetId -> DataURL/ObjectURL） */
export function useXhsGiftImageMap(
  giftsOrAssetIds: Array<XhsGiftDefinition | string | undefined | null>,
): Record<string, string> {
  const assetIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of giftsOrAssetIds) {
      if (!entry) continue;
      if (typeof entry === "string") {
        if (entry.trim()) ids.add(entry.trim());
      } else if (entry.imageAssetId) {
        ids.add(entry.imageAssetId);
      }
    }
    return Array.from(ids).sort();
  }, [giftsOrAssetIds]);

  const assetKey = assetIds.join("|");
  const [urlMap, setUrlMap] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const id of assetIds) {
      const cached = giftAssetUrlCache.get(id);
      if (cached) initial[id] = cached;
    }
    return initial;
  });

  useEffect(() => {
    if (assetIds.length === 0) return;
    let cancelled = false;

    const immediate: Record<string, string> = {};
    const missing: string[] = [];
    for (const id of assetIds) {
      const cached = giftAssetUrlCache.get(id);
      if (cached) immediate[id] = cached;
      else missing.push(id);
    }

    if (Object.keys(immediate).length > 0) {
      setUrlMap(prev => ({ ...prev, ...immediate }));
    }
    if (missing.length === 0) return;

    Promise.all(
      missing.map(async (id) => {
        try {
          const url = await getChatImageFromIndexedDB(id);
          return [id, url] as const;
        } catch {
          return [id, null] as const;
        }
      }),
    ).then((entries) => {
      if (cancelled) return;
      const loaded: Record<string, string> = {};
      for (const [id, url] of entries) {
        if (url) {
          giftAssetUrlCache.set(id, url);
          loaded[id] = url;
        }
      }
      if (Object.keys(loaded).length > 0) {
        setUrlMap(prev => ({ ...prev, ...loaded }));
      }
    });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assetKey]);

  return urlMap;
}

type Props = {
  ownerUserId: string;
  onClose: () => void;
  onUpdated?: (economy: XhsEconomyBucket) => void;
  onNotice?: (message: string) => void;
};

type EditorDraft = {
  id?: string;
  isBuiltin: boolean;
  name: string;
  icon: string;
  coins: string;
  category: XhsGiftCategory;
  effectTier: XhsGiftEffectTier;
  accentColor: string;
  imageAssetId?: string;
  imagePreviewUrl?: string;
  hidden: boolean;
};

const QUICK_EMOJIS = [
  "🎁", "❤️", "🌹", "🧋", "🍰", "🎀", "🎆", "💐",
  "🏎️", "💍", "👑", "🏰", "✈️", "🛳️", "🌌", "💎",
  "🐉", "🦊", "🧸", "🎵",
];

const ACCENT_SWATCHES = [
  "#ff2442",
  "#f43f5e",
  "#ec4899",
  "#f97316",
  "#f59e0b",
  "#eab308",
  "#14b8a6",
  "#38bdf8",
  "#6366f1",
  "#a855f7",
];

const EFFECT_TIER_OPTIONS: Array<{
  id: XhsGiftEffectTier;
  label: string;
  desc: string;
}> = [
  { id: "normal", label: "小额流光条", desc: "弹幕上方细长流光横幅" },
  { id: "banner", label: "浪漫飘屏", desc: "顶部高光横幅飘屏" },
  { id: "fullscreen", label: "神豪流光", desc: "2.5s 至尊流光飘屏" },
];

function getCategoryLabel(category: XhsGiftCategory): string {
  return XHS_GIFT_CATEGORIES.find(c => c.id === category)?.label ?? "亲民互动";
}

function getEffectTierLabel(tier: XhsGiftEffectTier): string {
  if (tier === "fullscreen") return "神豪流光";
  if (tier === "banner") return "浪漫飘屏";
  return "流光横幅";
}

function createNewGiftDraft(defaultCategory: XhsGiftCategory = "casual"): EditorDraft {
  const defaultsByCategory: Record<XhsGiftCategory, { coins: string; effectTier: XhsGiftEffectTier; color: string }> = {
    casual: { coins: "19", effectTier: "normal", color: "#ff2442" },
    romantic: { coins: "520", effectTier: "banner", color: "#ec4899" },
    luxury: { coins: "3344", effectTier: "fullscreen", color: "#a855f7" },
    supreme: { coins: "18888", effectTier: "fullscreen", color: "#f59e0b" },
  };
  const preset = defaultsByCategory[defaultCategory];
  return {
    isBuiltin: false,
    name: "",
    icon: "🎁",
    coins: preset.coins,
    category: defaultCategory,
    effectTier: preset.effectTier,
    accentColor: preset.color,
    hidden: false,
  };
}

export function XhsGiftWorkshopModal({
  ownerUserId,
  onClose,
  onUpdated,
  onNotice,
}: Props) {
  const [economy, setEconomy] = useState<XhsEconomyBucket>(() => loadXhsEconomyBucket(ownerUserId));
  const [filterCategory, setFilterCategory] = useState<"all" | XhsGiftCategory>("all");
  const [editor, setEditor] = useState<EditorDraft | null>(null);
  const [uploading, setUploading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [confirmResetAll, setConfirmResetAll] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const allGifts = useMemo(
    () => getEffectiveXhsGifts(ownerUserId, { includeHidden: true, economy }),
    [ownerUserId, economy],
  );
  const imageMap = useXhsGiftImageMap(allGifts);

  const visibleCount = useMemo(
    () => allGifts.filter(g => !g.hidden).length,
    [allGifts],
  );
  const hiddenCount = allGifts.length - visibleCount;
  const hasOverrides = hasAnyXhsGiftOverrides(economy);

  const filteredGifts = useMemo(() => {
    if (filterCategory === "all") return allGifts;
    return allGifts.filter(g => g.category === filterCategory);
  }, [allGifts, filterCategory]);

  const commitEconomy = (next: XhsEconomyBucket, toast?: string) => {
    setEconomy(next);
    onUpdated?.(next);
    if (toast) onNotice?.(toast);
  };

  const openEditGift = (gift: XhsGiftDefinition) => {
    setErrorMsg(null);
    setConfirmResetAll(false);
    setEditor({
      id: gift.id,
      isBuiltin: !gift.isCustom,
      name: gift.name,
      icon: gift.icon,
      coins: String(gift.coins),
      category: gift.category,
      effectTier: gift.effectTier,
      accentColor: gift.accentColor,
      imageAssetId: gift.imageAssetId,
      imagePreviewUrl: gift.imageAssetId ? imageMap[gift.imageAssetId] : undefined,
      hidden: Boolean(gift.hidden),
    });
  };

  const openCreateGift = () => {
    setErrorMsg(null);
    setConfirmResetAll(false);
    setEditor(createNewGiftDraft(filterCategory === "all" ? "casual" : filterCategory));
  };

  const handleUploadImage = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !editor) return;
    setUploading(true);
    setErrorMsg(null);
    try {
      const saved = await compressAndSaveXhsImage(file, {
        maxWidth: 256,
        maxHeight: 256,
        quality: 0.88,
      });
      giftAssetUrlCache.set(saved.assetId, saved.previewUrl);
      setEditor(prev =>
        prev
          ? {
              ...prev,
              imageAssetId: saved.assetId,
              imagePreviewUrl: saved.previewUrl,
            }
          : prev,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "图片上传失败，请换一张图片重试。");
    } finally {
      setUploading(false);
    }
  };

  const handleSaveEditor = () => {
    if (!editor) return;
    setErrorMsg(null);
    const coins = Math.round(Number(editor.coins) || 0);
    const res = upsertXhsGiftOverride({
      ownerUserId,
      id: editor.id,
      name: editor.name,
      icon: editor.icon,
      coins,
      category: editor.category,
      effectTier: editor.effectTier,
      accentColor: editor.accentColor,
      imageAssetId: editor.imageAssetId ?? null,
      hidden: editor.hidden,
    });
    if (!res.ok || !res.economy || !res.gift) {
      setErrorMsg(res.error || "保存礼物失败，请检查输入。");
      return;
    }
    commitEconomy(
      res.economy,
      editor.id ? `已更新礼物「${res.gift.name}」` : `已上架自定义礼物「${res.gift.name}」`,
    );
    setEditor(null);
  };

  const handleToggleHidden = (gift: XhsGiftDefinition) => {
    const nextHidden = !gift.hidden;
    const next = toggleXhsGiftHidden(ownerUserId, gift.id, nextHidden);
    commitEconomy(next, nextHidden ? `已下架「${gift.name}」` : `已重新上架「${gift.name}」`);
  };

  const handleDeleteCustom = (gift: XhsGiftDefinition) => {
    const next = deleteCustomXhsGift(ownerUserId, gift.id);
    commitEconomy(next, `已删除自定义礼物「${gift.name}」`);
    if (editor?.id === gift.id) setEditor(null);
  };

  const handleResetSingle = (gift: XhsGiftDefinition) => {
    const next = resetSingleBuiltinXhsGift(ownerUserId, gift.id);
    commitEconomy(next, `已还原默认档位「${gift.name}」`);
    if (editor?.id === gift.id) setEditor(null);
  };

  const handleResetAll = () => {
    const next = resetAllXhsGiftOverrides(ownerUserId);
    setConfirmResetAll(false);
    setEditor(null);
    commitEconomy(next, "已恢复默认 22 档礼物表");
  };

  const parsedDraftCoins = editor ? Math.max(0, Math.round(Number(editor.coins) || 0)) : 0;
  const draftCnyPreview = (parsedDraftCoins / XHS_COINS_PER_CNY).toFixed(parsedDraftCoins % 10 === 0 ? 0 : 1);

  return (
    <div className="xhs-modal-backdrop" onClick={onClose}>
      <section
        className="xhs-profile-edit-sheet xhs-v2-sheet xhs-gift-ws-sheet"
        onClick={event => event.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="直播间礼物工坊"
      >
        <header className="xhs-profile-edit-header">
          <div className="xhs-v2-sheet-title-wrap">
            <Gift size={17} />
            <strong>{editor ? (editor.id ? "编辑礼物档位" : "新增自定义礼物") : "礼物工坊 · 管理档位"}</strong>
          </div>
          <button
            type="button"
            className="xhs-sheet-close-btn"
            onClick={editor ? () => { setEditor(null); setErrorMsg(null); } : onClose}
            aria-label={editor ? "返回礼物列表" : "关闭"}
          >
            <X size={16} />
          </button>
        </header>

        <div className="xhs-profile-edit-body xhs-v2-sheet-body xhs-gift-ws-body">
          {editor ? (
            <div className="xhs-gift-ws-editor">
              {errorMsg ? <div className="xhs-eco-alert is-error">{errorMsg}</div> : null}

              {/* 实时预览卡 */}
              <div className="xhs-gift-ws-preview-card">
                <div
                  className="xhs-gift-ws-preview-visual"
                  style={{ borderColor: editor.accentColor }}
                >
                  {editor.imagePreviewUrl ? (
                    <img src={editor.imagePreviewUrl} alt={editor.name || "礼物预览"} />
                  ) : (
                    <span>{editor.icon || "🎁"}</span>
                  )}
                </div>
                <div className="xhs-gift-ws-preview-meta">
                  <strong>{editor.name.trim() || "未命名礼物"}</strong>
                  <div className="xhs-gift-ws-preview-tags">
                    <em>{parsedDraftCoins.toLocaleString()} 薯币（约 ¥{draftCnyPreview}）</em>
                    <span>{getCategoryLabel(editor.category)}</span>
                    <span>{getEffectTierLabel(editor.effectTier)}</span>
                  </div>
                </div>
              </div>

              <div className="xhs-profile-edit-row-2">
                <div className="xhs-profile-edit-field">
                  <span className="xhs-profile-edit-section-title">NAME <em>礼物名称</em></span>
                  <input
                    className="xhs-profile-edit-pill"
                    value={editor.name}
                    maxLength={14}
                    placeholder="如：落日灯牌"
                    onChange={e => setEditor(prev => (prev ? { ...prev, name: e.target.value } : prev))}
                  />
                </div>
                <div className="xhs-profile-edit-field">
                  <span className="xhs-profile-edit-section-title">COINS <em>薯币价格</em></span>
                  <input
                    type="number"
                    min={1}
                    max={999999}
                    step={1}
                    className="xhs-profile-edit-pill"
                    value={editor.coins}
                    placeholder="1 ~ 999999"
                    onChange={e => setEditor(prev => (prev ? { ...prev, coins: e.target.value } : prev))}
                  />
                </div>
              </div>

              {/* 图标与自定义图片 */}
              <div className="xhs-profile-edit-field">
                <span className="xhs-profile-edit-section-title">VISUAL <em>礼物图标（Emoji 或本地图片）</em></span>
                <div className="xhs-gift-ws-visual-row">
                  <input
                    className="xhs-profile-edit-pill xhs-gift-ws-emoji-input"
                    value={editor.icon}
                    maxLength={8}
                    placeholder="🎁"
                    onChange={e => setEditor(prev => (prev ? { ...prev, icon: e.target.value } : prev))}
                  />
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    style={{ display: "none" }}
                    onChange={e => void handleUploadImage(e)}
                  />
                  <button
                    type="button"
                    className="xhs-v2-ghost-btn xhs-gift-ws-upload-btn"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={uploading}
                  >
                    {uploading ? <Loader2 size={14} className="cp-spin" /> : <ImagePlus size={14} />}
                    <span>{editor.imageAssetId ? "更换图片" : "上传礼物图"}</span>
                  </button>
                  {editor.imageAssetId ? (
                    <button
                      type="button"
                      className="xhs-v2-ghost-btn xhs-gift-ws-clear-img-btn"
                      onClick={() =>
                        setEditor(prev =>
                          prev
                            ? { ...prev, imageAssetId: undefined, imagePreviewUrl: undefined }
                            : prev,
                        )
                      }
                    >
                      改用 Emoji
                    </button>
                  ) : null}
                </div>
                <div className="xhs-gift-ws-emoji-bar">
                  {QUICK_EMOJIS.map(emoji => (
                    <button
                      key={emoji}
                      type="button"
                      className={editor.icon === emoji && !editor.imageAssetId ? "is-active" : ""}
                      onClick={() =>
                        setEditor(prev =>
                          prev
                            ? { ...prev, icon: emoji, imageAssetId: undefined, imagePreviewUrl: undefined }
                            : prev,
                        )
                      }
                    >
                      {emoji}
                    </button>
                  ))}
                </div>
              </div>

              {/* 礼物分组 */}
              <div className="xhs-profile-edit-field">
                <span className="xhs-profile-edit-section-title">CATEGORY <em>所属分组</em></span>
                <div className="xhs-gift-ws-choice-grid">
                  {XHS_GIFT_CATEGORIES.map(cat => (
                    <button
                      key={cat.id}
                      type="button"
                      className={editor.category === cat.id ? "is-active" : ""}
                      onClick={() => setEditor(prev => (prev ? { ...prev, category: cat.id } : prev))}
                    >
                      <strong>{cat.label}</strong>
                      <span>{cat.rangeHint}</span>
                    </button>
                  ))}
                </div>
              </div>

              {/* 特效档位 */}
              <div className="xhs-profile-edit-field">
                <span className="xhs-profile-edit-section-title">EFFECT TIER <em>飘屏特效档位</em></span>
                <div className="xhs-gift-ws-tier-grid">
                  {EFFECT_TIER_OPTIONS.map(opt => (
                    <button
                      key={opt.id}
                      type="button"
                      className={editor.effectTier === opt.id ? "is-active" : ""}
                      onClick={() => setEditor(prev => (prev ? { ...prev, effectTier: opt.id } : prev))}
                    >
                      <strong>{opt.label}</strong>
                      <span>{opt.desc}</span>
                    </button>
                  ))}
                </div>
              </div>

              {/* 流光主题色 */}
              <div className="xhs-profile-edit-field">
                <span className="xhs-profile-edit-section-title">ACCENT COLOR <em>流光强调色</em></span>
                <div className="xhs-gift-ws-swatches">
                  {ACCENT_SWATCHES.map(color => (
                    <button
                      key={color}
                      type="button"
                      className={editor.accentColor.toLowerCase() === color.toLowerCase() ? "is-active" : ""}
                      style={{ background: color }}
                      onClick={() => setEditor(prev => (prev ? { ...prev, accentColor: color } : prev))}
                      aria-label={`选择颜色 ${color}`}
                    >
                      {editor.accentColor.toLowerCase() === color.toLowerCase() ? <Check size={12} /> : null}
                    </button>
                  ))}
                </div>
              </div>

              {/* 编辑操作底栏 */}
              <div className="xhs-gift-ws-editor-actions">
                <button
                  type="button"
                  className="xhs-v2-ghost-btn"
                  onClick={() => {
                    setEditor(null);
                    setErrorMsg(null);
                  }}
                >
                  <span>取消</span>
                </button>
                <button
                  type="button"
                  className="xhs-v2-primary-btn"
                  onClick={handleSaveEditor}
                  disabled={uploading}
                >
                  <Sparkles size={15} />
                  <span>{editor.id ? "保存修改" : "上架到礼物库"}</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="xhs-gift-ws-manager">
              {/* 顶部摘要 + 新增/恢复操作 */}
              <div className="xhs-gift-ws-summary-bar">
                <div className="xhs-gift-ws-summary-copy">
                  <strong>已上架 {visibleCount} 档{hiddenCount > 0 ? ` · 已下架 ${hiddenCount} 档` : ""}</strong>
                  <span>自定义礼物仅对当前用户生效，送礼面板、角色刷礼与账单实时同步</span>
                </div>
                <div className="xhs-gift-ws-summary-btns">
                  <button
                    type="button"
                    className="xhs-v2-primary-btn xhs-gift-ws-add-btn"
                    onClick={openCreateGift}
                  >
                    <Plus size={14} />
                    <span>新增礼物</span>
                  </button>
                  {hasOverrides ? (
                    confirmResetAll ? (
                      <div className="xhs-gift-ws-confirm-reset">
                        <button
                          type="button"
                          className="xhs-v2-primary-btn xhs-gift-ws-danger-btn"
                          onClick={handleResetAll}
                        >
                          确认恢复默认
                        </button>
                        <button
                          type="button"
                          className="xhs-v2-ghost-btn xhs-gift-ws-compact-btn"
                          onClick={() => setConfirmResetAll(false)}
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="xhs-v2-ghost-btn xhs-gift-ws-compact-btn"
                        onClick={() => setConfirmResetAll(true)}
                      >
                        <RotateCcw size={13} />
                        <span>恢复默认礼物表</span>
                      </button>
                    )
                  ) : null}
                </div>
              </div>

              {/* 4 大分组筛选条 */}
              <div className="xhs-gift-ws-filter-bar">
                <button
                  type="button"
                  className={filterCategory === "all" ? "is-active" : ""}
                  onClick={() => setFilterCategory("all")}
                >
                  全部 ({allGifts.length})
                </button>
                {XHS_GIFT_CATEGORIES.map(cat => {
                  const count = allGifts.filter(g => g.category === cat.id).length;
                  return (
                    <button
                      key={cat.id}
                      type="button"
                      className={filterCategory === cat.id ? "is-active" : ""}
                      onClick={() => setFilterCategory(cat.id)}
                    >
                      {cat.label} ({count})
                    </button>
                  );
                })}
              </div>

              {/* 礼物清单（无 backdrop-filter，iOS 顺滑滚动） */}
              <div className="xhs-gift-ws-list">
                {filteredGifts.length === 0 ? (
                  <div className="xhs-v2-empty-hint">该分组暂无礼物，点击上方「新增礼物」创建一个吧</div>
                ) : filteredGifts.map((gift) => {
                  const imgUrl = gift.imageAssetId ? imageMap[gift.imageAssetId] : undefined;
                  const modifiedBuiltin = !gift.isCustom && isBuiltinXhsGiftModified(gift.id, economy);
                  return (
                    <div
                      key={gift.id}
                      className={`xhs-gift-ws-row ${gift.hidden ? "is-hidden" : ""}`}
                    >
                      <div
                        className="xhs-gift-ws-row-icon"
                        style={{ borderColor: `${gift.accentColor}55` }}
                      >
                        {imgUrl ? (
                          <img src={imgUrl} alt={gift.name} />
                        ) : (
                          <span>{gift.icon}</span>
                        )}
                      </div>

                      <div className="xhs-gift-ws-row-meta">
                        <div className="xhs-gift-ws-row-title">
                          <strong>{gift.name}</strong>
                          {gift.isCustom ? <i className="is-custom">自定义</i> : null}
                          {modifiedBuiltin ? <i className="is-edited">已修改</i> : null}
                          {gift.hidden ? <i className="is-off">已下架</i> : null}
                        </div>
                        <div className="xhs-gift-ws-row-sub">
                          <b>{gift.coins.toLocaleString()} 薯币</b>
                          <span>{getCategoryLabel(gift.category)}</span>
                          <span>{getEffectTierLabel(gift.effectTier)}</span>
                        </div>
                      </div>

                      <div className="xhs-gift-ws-row-ops">
                        <button
                          type="button"
                          className={`xhs-gift-ws-op-btn ${gift.hidden ? "is-off" : ""}`}
                          onClick={() => handleToggleHidden(gift)}
                          title={gift.hidden ? "重新上架" : "下架隐藏"}
                          aria-label={gift.hidden ? `上架${gift.name}` : `下架${gift.name}`}
                        >
                          {gift.hidden ? <EyeOff size={14} /> : <Eye size={14} />}
                        </button>
                        <button
                          type="button"
                          className="xhs-gift-ws-op-btn"
                          onClick={() => openEditGift(gift)}
                          title="编辑礼物"
                          aria-label={`编辑${gift.name}`}
                        >
                          <Pencil size={14} />
                        </button>
                        {gift.isCustom ? (
                          <button
                            type="button"
                            className="xhs-gift-ws-op-btn is-danger"
                            onClick={() => handleDeleteCustom(gift)}
                            title="删除自定义礼物"
                            aria-label={`删除${gift.name}`}
                          >
                            <Trash2 size={14} />
                          </button>
                        ) : modifiedBuiltin ? (
                          <button
                            type="button"
                            className="xhs-gift-ws-op-btn"
                            onClick={() => handleResetSingle(gift)}
                            title="还原默认"
                            aria-label={`还原${gift.name}`}
                          >
                            <RotateCcw size={13} />
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
