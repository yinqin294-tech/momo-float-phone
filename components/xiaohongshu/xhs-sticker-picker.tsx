"use client";

import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { ImagePlus, Loader2, Smile, Sticker } from "lucide-react";
import {
  loadAllXhsAvailableStickerCatalog,
  parseXhsTextWithStickers,
  resolveAllXhsStickerUrlMap,
  uploadStickerFromXhs,
} from "@/lib/xiaohongshu-stickers";
import { CheckPhoneBilingualText } from "@/components/checkphone/checkphone-bilingual-text";

type XhsStickerMessageBodyProps = {
  text: string;
  stickerName?: string;
  stickerUrl?: string;
  stickerUrlMap: Record<string, string>;
  tone?: "xiaohongshu" | "light";
  collapseBilingualTranslation?: boolean;
};

/** 统一渲染「文字 + 真实表情包图片/大表情」并彻底净化未命中的原始协议标签 */
export function XhsStickerMessageBody({
  text,
  stickerName,
  stickerUrl,
  stickerUrlMap,
  tone = "xiaohongshu",
  collapseBilingualTranslation = true,
}: XhsStickerMessageBodyProps) {
  const { cleanText, stickers } = useMemo(
    () => parseXhsTextWithStickers(text, stickerUrlMap, stickerName, stickerUrl),
    [text, stickerUrlMap, stickerName, stickerUrl],
  );

  return (
    <div className="xhs-rich-sticker-body">
      {cleanText ? (
        <p>
          <CheckPhoneBilingualText
            text={cleanText}
            tone={tone}
            variant="inline"
            collapseBilingualTranslation={collapseBilingualTranslation}
          />
        </p>
      ) : null}
      {stickers.length > 0 ? (
        <div className="xhs-rendered-stickers-row">
          {stickers.map((item, idx) =>
            item.url ? (
              <img
                key={`${item.name}_${idx}`}
                src={item.url}
                alt={item.name}
                title={item.name}
                className="xhs-rendered-sticker-img"
              />
            ) : (
              <span
                key={`${item.name}_${idx}`}
                className="xhs-rendered-sticker-emoji"
                title={item.name}
              >
                {item.emoji}
              </span>
            ),
          )}
        </div>
      ) : null}
    </div>
  );
}

type XhsStickerPickerProps = {
  onPickEmoji: (emoji: string) => void;
  onPickSticker: (sticker: { name: string; url?: string; emoji?: string }) => void;
  onStickerCatalogUpdated?: () => void;
  onNotice?: (message: string) => void;
};

const QUICK_EMOJIS = [
  "😊", "😂", "🤣", "🥺", "😭", "😳", "😏", "🙄",
  "👍", "❤️", "🔥", "✨", "🌸", "🍵", "🥰", "🤔",
  "😎", "🙌", "💌", "🫶", "🤡", "💀", "🎉", "☕",
];

export function XhsStickerPicker({
  onPickEmoji,
  onPickSticker,
  onStickerCatalogUpdated,
  onNotice,
}: XhsStickerPickerProps) {
  const [tab, setTab] = useState<"custom" | "builtin" | "emoji">("custom");
  const [catalog, setCatalog] = useState(() => loadAllXhsAvailableStickerCatalog());
  const [activePackId, setActivePackId] = useState<string>(() => catalog.customPacks[0]?.id ?? "");
  const [urlMap, setUrlMap] = useState<Record<string, string>>({});
  const [uploading, setUploading] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    resolveAllXhsStickerUrlMap().then((map) => {
      if (!cancelled) setUrlMap(map);
    });
    return () => {
      cancelled = true;
    };
  }, [catalog]);

  useEffect(() => {
    if (catalog.customPacks.length === 0 && tab === "custom") {
      setTab("builtin");
    } else if (catalog.customPacks.length > 0 && !catalog.customPacks.some(p => p.id === activePackId)) {
      setActivePackId(catalog.customPacks[0].id);
    }
  }, [catalog.customPacks, activePackId, tab]);

  async function handleUploadFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || uploading) return;
    setUploading(true);
    try {
      const res = await uploadStickerFromXhs(file);
      if (!res.ok) {
        onNotice?.(res.error || "上传表情包失败");
        return;
      }
      const nextCatalog = loadAllXhsAvailableStickerCatalog();
      setCatalog(nextCatalog);
      setTab("custom");
      if (nextCatalog.customPacks[0]?.id) {
        setActivePackId(nextCatalog.customPacks[0].id);
      }
      onStickerCatalogUpdated?.();
      onNotice?.(`已上传表情包「${res.name}」，小红书与聊天均可直接使用`);
    } catch (err) {
      onNotice?.(err instanceof Error ? err.message : "上传表情包失败");
    } finally {
      setUploading(false);
    }
  }

  const activePack = catalog.customPacks.find(p => p.id === activePackId) ?? catalog.customPacks[0] ?? null;

  return (
    <div className="xhs-sticker-picker" onMouseDown={e => e.preventDefault()}>
      <div className="xhs-sticker-picker-head">
        <div className="xhs-sticker-picker-tabs">
          <button
            type="button"
            className={tab === "custom" ? "is-active" : ""}
            onClick={() => setTab("custom")}
          >
            <Sticker size={13} />
            自传表情
          </button>
          <button
            type="button"
            className={tab === "builtin" ? "is-active" : ""}
            onClick={() => setTab("builtin")}
          >
            系统表情
          </button>
          <button
            type="button"
            className={tab === "emoji" ? "is-active" : ""}
            onClick={() => setTab("emoji")}
          >
            <Smile size={13} />
            Emoji
          </button>
        </div>
        <button
          type="button"
          className="xhs-sticker-upload-btn"
          onClick={() => fileRef.current?.click()}
          disabled={uploading}
        >
          {uploading ? <Loader2 size={13} className="cp-spin" /> : <ImagePlus size={13} />}
          <span>上传</span>
        </button>
        <input ref={fileRef} type="file" accept="image/*" hidden onChange={handleUploadFile} />
      </div>

      {tab === "custom" ? (
        <div className="xhs-sticker-picker-body">
          {catalog.customPacks.length > 1 ? (
            <div className="xhs-sticker-pack-pills">
              {catalog.customPacks.map(pack => (
                <button
                  key={pack.id}
                  type="button"
                  className={pack.id === activePack?.id ? "is-active" : ""}
                  onClick={() => setActivePackId(pack.id)}
                >
                  {pack.name}
                </button>
              ))}
            </div>
          ) : null}
          {!activePack || activePack.stickers.length === 0 ? (
            <div className="xhs-sticker-empty">
              <span>暂无自传表情包，点右上角「上传」即可添加（与聊天 APP 表情库互通）</span>
            </div>
          ) : (
            <div className="xhs-sticker-grid">
              {activePack.stickers.map(item => {
                const url = urlMap[item.name] || item.externalUrl;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="xhs-sticker-tile"
                    onClick={() => onPickSticker({ name: item.name, url })}
                    title={item.name}
                  >
                    {url ? <img src={url} alt={item.name} /> : <span>{item.name}</span>}
                    <em>{item.name}</em>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      ) : tab === "builtin" ? (
        <div className="xhs-sticker-picker-body">
          <div className="xhs-sticker-grid xhs-sticker-grid--builtin">
            {catalog.builtin.map(item => (
              <button
                key={item.name}
                type="button"
                className="xhs-sticker-tile"
                onClick={() => onPickSticker({ name: item.name, emoji: item.emoji })}
                title={item.name}
              >
                <span className="xhs-sticker-tile-emoji">{item.emoji}</span>
                <em>{item.name}</em>
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div className="xhs-sticker-picker-body">
          <div className="xhs-sticker-emoji-grid">
            {QUICK_EMOJIS.map(emoji => (
              <button key={emoji} type="button" onClick={() => onPickEmoji(emoji)}>
                {emoji}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
