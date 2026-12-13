"use client";

import { useEffect, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { loadMapPreferences, saveMapPreferences, type MapPreferences, type FacingMapPage } from "@/lib/facing-map-storage";
import { loadApiConfigs } from "@/lib/settings-storage";
import { getThemeAssetMap } from "@/lib/theme-storage";
import { extensionPosition, hasFacingImageApiConfigured, type MapExtension } from "@/lib/facing-map-engine";

export function MapSheet({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  return <div className="facing-overlay fmap-overlay" onClick={onClose}>
    <section className="facing-sheet fmap-sheet" role="dialog" aria-modal="true" aria-label={title} onClick={event => event.stopPropagation()}>
      <header><h2>{title}</h2><button type="button" className="facing-icon" aria-label="关闭弹窗" onClick={onClose}><X size={18} /></button></header>
      {children}
    </section>
  </div>;
}

export function FacingMapSettings({ onBack }: { onBack: () => void }) {
  const [settings, setSettings] = useState(loadMapPreferences);
  const [apiConfigs] = useState(loadApiConfigs);
  const [hasImageApi] = useState(() => hasFacingImageApiConfigured());
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function save() {
    if (![settings.width, settings.height].every(value => Number.isSafeInteger(value) && value > 0)) { setError("请填写有效的图片宽高。"); return; }
    setBusy(true); setError("");
    try { await saveMapPreferences(settings); onBack(); }
    catch { setError("设置保存失败，请重试。"); }
    finally { setBusy(false); }
  }
  return <>
    <header className="facing-header"><button type="button" className="facing-back" aria-label="返回" onClick={onBack}>‹</button><h1>面对面地图独立设置</h1></header>
    <main className="facing-scroll facing-form">
      <div className="fmap-settings-section">
        <h3>独立地图生成 API（不与「设置 → 各 APP 独立设置」共用）</h3>
        <label>
          地图生成文字 API（来自「设置 → API 设置」）
          <select
            aria-label="面对面地图生成文字API"
            value={settings.textApiConfigId ?? ""}
            onChange={event => setSettings({ ...settings, textApiConfigId: event.target.value })}
          >
            <option value="">默认：跟随面对面文字绑定</option>
            {apiConfigs.map(cfg => (
              <option key={cfg.id} value={cfg.id}>
                {cfg.name || cfg.defaultModel || "未命名 API"}{cfg.defaultModel ? ` · ${cfg.defaultModel}` : ""}
              </option>
            ))}
          </select>
        </label>
        <p className="fmap-note">
          用于大地图方案规划、境外旅游整张地图后台自动生成、地点内部地图生成及动向刷新。
          {!apiConfigs.length ? "（当前「设置 → API 设置」暂无配置，请先去添加）" : ""}
        </p>
        <p className="fmap-note">
          当前生图 API 状态：{hasImageApi ? "已配置（可自由选择生图或纯文本矢量地图）" : "未配置（自动使用类高德/Apple Maps 现代纯文本矢量地图，无需生图也可完整体验）"}
        </p>
      </div>

      <div className="fmap-settings-section">
        <h3>显示模式与日程联动</h3>
        <label>
          地图展示方式
          <select
            aria-label="地图展示方式"
            value={settings.renderMode ?? "auto"}
            onChange={event => setSettings({ ...settings, renderMode: event.target.value as "auto" | "vector" })}
          >
            <option value="auto">智能模式（有底图显示图片，无底图自动显示纯文本矢量地图）</option>
            <option value="vector">纯文本矢量地图模式（类地图 APP 风格，省流免生图）</option>
          </select>
        </label>
        <label className="fmap-check">
          <input
            type="checkbox"
            checked={settings.realWorldGeography !== false}
            onChange={event => setSettings({ ...settings, realWorldGeography: event.target.checked })}
          />
          <span>依据现实世界地理与建筑结构生成（生成后用户可自由修改）</span>
        </label>
        <label className="fmap-check">
          <input
            type="checkbox"
            checked={settings.syncFromCalendar !== false}
            onChange={event => setSettings({ ...settings, syncFromCalendar: event.target.checked })}
          />
          <span>与日程双向联动（日程新地点自动入图；国外旅游地点后台自动生成整张国外地图）</span>
        </label>
      </div>

      <div className="fmap-settings-section">
        <h3>提示词与底图尺寸（生图可选）</h3>
        <label>文字描述额外提示词<textarea aria-label="文字描述额外提示词" value={settings.descriptionPrompt} onChange={event => setSettings({ ...settings, descriptionPrompt: event.target.value })}
          placeholder="例如依照现实街道和地铁线布局，保留旧城区与河岸。" /></label>
        <label>生图额外提示词<textarea aria-label="生图额外提示词" value={settings.imagePrompt} onChange={event => setSettings({ ...settings, imagePrompt: event.target.value })}
          placeholder="例如低饱和半俯视地图，建筑轮廓简洁（未配生图 API 可留空）。" /></label>
        <MapDimensions value={settings} onChange={patch => setSettings({ ...settings, ...patch })} />
        <p className="fmap-note">大地图默认方形，内部地图默认横向。尺寸仅在调用生图 API 时生效。</p>
      </div>

      {error && <p role="alert" className="facing-error">{error}</p>}
      <button type="button" className="facing-primary" disabled={busy} onClick={() => void save()}>保存地图设置</button>
    </main>
  </>;
}
export function MapDimensions({ value, onChange }: { value: Pick<MapPreferences, "width" | "height">; onChange: (patch: Pick<MapPreferences, "width" | "height">) => void }) {
  return <>
    <label>图片比例<select value="custom" onChange={event => {
      const [width, height] = event.target.value.split("x").map(Number);
      if (width && height) onChange({ width, height });
    }}>
      <option value="custom">自定义 · {value.width} × {value.height}</option>
      <option value="1024x1024">1:1 方形</option><option value="1536x1152">4:3 横向</option>
      <option value="1152x1536">3:4 竖向</option><option value="1536x864">16:9 横屏</option><option value="864x1536">9:16 竖屏</option>
    </select></label>
    <div className="facing-pair"><label>宽度（像素）<input type="number" min={1} value={value.width}
      onChange={event => onChange({ ...value, width: +event.target.value })} /></label>
      <label>高度（像素）<input type="number" min={1} value={value.height}
        onChange={event => onChange({ ...value, height: +event.target.value })} /></label></div>
  </>;
}

export function MapExpansionPreview({ page, source, extension }: { page: FacingMapPage; source: string; extension: MapExtension }) {
  const [images, setImages] = useState<Record<string, string>>({});
  const [height, setHeight] = useState(1000);
  useEffect(() => {
    let active = true;
    void getThemeAssetMap(page.tiles.map(tile => tile.mediaId)).then(result => { if (active) setImages(result); });
    const image = new Image();
    image.onload = () => { if (active && image.naturalWidth) setHeight(1000 * image.naturalHeight / image.naturalWidth); };
    image.src = source;
    return () => { active = false; image.onload = null; };
  }, [page, source]);
  const position = extensionPosition(extension.tile, extension.direction, 1000, height);
  const x = Math.min(position.x, ...page.tiles.map(tile => tile.x));
  const y = Math.min(position.y, ...page.tiles.map(tile => tile.y));
  const width = Math.max(position.x + 1000, ...page.tiles.map(tile => tile.x + tile.width)) - x;
  const totalHeight = Math.max(position.y + height, ...page.tiles.map(tile => tile.y + tile.height)) - y;
  return <svg className="fmap-candidate" viewBox={`${x} ${y} ${width} ${totalHeight}`} role="img" aria-label="新旧地图拼接预览">
    <image href={source} x={position.x} y={position.y} width={1000} height={height} preserveAspectRatio="none" />
    {[...page.tiles].reverse().map(tile => images[tile.mediaId] && <image key={tile.id} href={images[tile.mediaId]}
      x={tile.x} y={tile.y} width={tile.width} height={tile.height} preserveAspectRatio="none" />)}
    <rect x={position.x} y={position.y} width={1000} height={height} fill="none" stroke="#72896c" strokeWidth={4} strokeDasharray="12 8" />
  </svg>;
}
