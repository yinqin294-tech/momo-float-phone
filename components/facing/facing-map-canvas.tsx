"use client";

import { useEffect, useId, useRef, useState, type PointerEvent } from "react";
import type { Character } from "@/lib/character-types";
import { getThemeAssetMap } from "@/lib/theme-storage";
import { mapImageBounds, coverMapView } from "@/lib/facing-map-viewport";
import { transformMapTile } from "@/lib/facing-map-editing";
import { loadMapViewMode, saveMapViewMode } from "@/lib/facing-map-plans";
import {
  calculatePlacesDistance,
  formatDistanceMeters,
  getPageScaleMetersPer1000,
  mapBounds,
  placeOnMapPage,
  routePoint,
  type FacingAtlas,
  type FacingMapPage,
  type MapPlaceCategory,
  type MapPoint,
  type MapSnapshot,
  type MapVectorRoadKind,
  type MapVectorZoneKind,
} from "@/lib/facing-map-storage";
import type {
  DerivedMapPresenceResult,
  MapPresenceCluster,
  MapPresenceEntity,
} from "@/lib/world-map-presence";

const PLACE_CATEGORY_COLORS: Record<MapPlaceCategory, string> = {
  home: "#d97757",
  work: "#4a7c9b",
  food: "#e08e36",
  shop: "#c26a8b",
  transit: "#3b82c4",
  park: "#4b9e62",
  culture: "#7b63a8",
  hotel: "#2d9387",
  landmark: "#d6514d",
  room: "#5c785f",
  other: "#5c785f",
};

const ZONE_STYLE: Record<MapVectorZoneKind, { fill: string; stroke: string; text: string }> = {
  district: { fill: "#eae7de", stroke: "#dad5c7", text: "#7d796c" },
  park: { fill: "#d6ebd2", stroke: "#b8d9b2", text: "#4f7c4b" },
  water: { fill: "#c6e3f7", stroke: "#a4cfee", text: "#4a7fa3" },
  commercial: { fill: "#f6e7d4", stroke: "#e7cfa9", text: "#967047" },
  residential: { fill: "#eeece4", stroke: "#dcd8cb", text: "#7b786d" },
  campus: { fill: "#e7e4f2", stroke: "#d0cae6", text: "#675f8a" },
  building: { fill: "#e6ebe7", stroke: "#c4d0c7", text: "#536859" },
  room: { fill: "#ffffff", stroke: "#c2cdc5", text: "#4f6255" },
  corridor: { fill: "#e8eee9", stroke: "#cfd9d1", text: "#6c7e71" },
};

const ROAD_STYLE: Record<MapVectorRoadKind, { outer: string; inner: string; width: number; dash?: string }> = {
  highway: { outer: "#e0aa4a", inner: "#fbd888", width: 12 },
  avenue: { outer: "#d4d0c5", inner: "#ffffff", width: 9 },
  street: { outer: "#dcd8cd", inner: "#fbfaf7", width: 6 },
  metro: { outer: "#ffffff", inner: "#6e82d8", width: 5, dash: "12 8" },
  river: { outer: "#9ac9eb", inner: "#bfe0f7", width: 14 },
  corridor: { outer: "#c8d4cb", inner: "#eff4f0", width: 10 },
};

export function FacingMapCanvas({ atlas, page, characters, snapshot, selectedId, editing, travel, userPlaceId, userAvatar, userName,
  renderMode = "auto", onPlace, onPoint, onMove, tileEditing = false, selectedTileId, onTile, onTileMove,
  livePresence, onSelectEntity, onSelectCluster }: {
  atlas: FacingAtlas; page: FacingMapPage; characters: Character[]; snapshot?: MapSnapshot; selectedId?: string;
  editing: boolean; tileEditing?: boolean; selectedTileId?: string; onTile?: (id: string) => void; onTileMove?: (id: string, point: MapPoint) => void;
  renderMode?: "auto" | "vector";
  travel?: { paths: { character?: Character; points: MapPoint[]; progress: number }[]; dashed: boolean };
  userPlaceId?: string; userAvatar?: string; userName: string;
  onPlace: (id: string) => void; onPoint: (point: MapPoint) => void; onMove: (id: string, point: MapPoint) => void;
  livePresence?: DerivedMapPresenceResult;
  onSelectEntity?: (entity: MapPresenceEntity) => void;
  onSelectCluster?: (cluster: MapPresenceCluster) => void;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const [images, setImages] = useState<Record<string, string>>({});
  const views = useRef(new Map<string, { x: number; y: number; scale: number }>());
  const [cover, setCover] = useState(() => loadMapViewMode() === "cover");
  const [viewError, setViewError] = useState("");
  const clipPrefix = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const [movedTile, setMovedTile] = useState<{ id: string; point: MapPoint }>();
  const [viewport, setViewport] = useState({ width: 390, height: 600 });
  const [view, setView] = useState({ x: 0, y: 0, scale: .4 });
  const viewRef = useRef(view);
  const [movedPlace, setMovedPlace] = useState<{ id: string; point: MapPoint }>();
  const pointers = useRef(new Map<number, MapPoint>());
  const gesture = useRef<{ origin: MapPoint; view: typeof view; distance?: number; placeId?: string; tileId?: string; targetTileId?: string; targetId?: string; presenceId?: string; clusterId?: string; moved: boolean } | undefined>(undefined);
  const originalTile = page.tiles.find(tile => tile.id === movedTile?.id);
  const display = originalTile && movedTile ? transformMapTile(page, originalTile.id, { ...originalTile, ...movedTile.point }) : page;
  const bounds = mapBounds(display);
  const imageBounds = mapImageBounds(page);
  const ids = page.tiles.map(tile => tile.mediaId).join("|");
  const viewKey = `${page.id}:${cover ? "cover" : "fit"}`;
  const margin = 100 / view.scale;
  const visibleTiles = display.tiles.filter(tile => tile.x + tile.width >= -view.x / view.scale - margin
    && tile.x <= (viewport.width - view.x) / view.scale + margin
    && tile.y + tile.height >= -view.y / view.scale - margin
    && tile.y <= (viewport.height - view.y) / view.scale + margin);
  useEffect(() => {
    let active = true;
    void getThemeAssetMap(page.tiles.map(tile => tile.mediaId)).then(result => { if (active) setImages(result); });
    return () => { active = false; };
  }, [ids]);

  function apply(next: typeof view) {
    const rect = frame.current?.getBoundingClientRect();
    const constrained = cover && rect?.width && rect.height ? coverMapView(next, rect, imageBounds) : next;
    viewRef.current = constrained; views.current.set(viewKey, constrained); setView(constrained);
  }
  function fit() {
    const rect = frame.current?.getBoundingClientRect();
    if (!rect || !rect.width || !rect.height) return;
    const area = cover ? imageBounds : bounds;
    const scale = cover ? Math.max(rect.width / area.width, rect.height / area.height) : Math.min(rect.width / area.width, rect.height / area.height) * .9;
    apply({ scale, x: (rect.width - area.width * scale) / 2 - area.x * scale,
      y: (rect.height - area.height * scale) / 2 - area.y * scale });
  }
  function chooseMode(next: boolean) {
    setViewError("");
    setCover(next);
    if (next === cover) fit();
    void saveMapViewMode(next ? "cover" : "fit").catch(() => setViewError("看图模式保存失败，请重试。"));
  }
  useEffect(() => {
    let initialized = false;
    const measure = () => {
      const rect = frame.current?.getBoundingClientRect();
      if (!rect?.width || !rect.height) return;
      setViewport(previous => previous.width === rect.width && previous.height === rect.height ? previous : { width: rect.width, height: rect.height });
      if (!initialized) {
        initialized = true;
        const saved = views.current.get(viewKey);
        if (saved) apply(saved); else fit();
      } else if (cover) apply(viewRef.current);
    };
    measure();
    // A details panel or toolbar resizing must never reset the user's zoom or pan.
    const observer = new ResizeObserver(measure);
    if (frame.current) observer.observe(frame.current);
    return () => observer.disconnect();
  }, [viewKey, cover ? imageBounds.x : 0, cover ? imageBounds.y : 0, cover ? imageBounds.width : 0, cover ? imageBounds.height : 0]);
  const hadTiles = useRef(page.tiles.length > 0);
  useEffect(() => {
    if (!hadTiles.current && page.tiles.length) fit();
    hadTiles.current = page.tiles.length > 0;
  }, [page.id, page.tiles.length]);
  function local(event: { clientX: number; clientY: number }) {
    const rect = frame.current!.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }
  function world(point: MapPoint) {
    const current = viewRef.current;
    return { x: (point.x - current.x) / current.scale, y: (point.y - current.y) / current.scale };
  }
  function zoom(factor: number, anchor?: MapPoint) {
    const rect = frame.current?.getBoundingClientRect();
    if (!rect) return;
    const at = anchor ?? { x: rect.width / 2, y: rect.height / 2 };
    const current = viewRef.current;
    const minimum = cover ? Math.max(rect.width / imageBounds.width, rect.height / imageBounds.height) : .05;
    const scale = Math.max(minimum, Math.min(Math.max(8, minimum * 8), current.scale * factor));
    const ratio = scale / current.scale;
    apply({ scale, x: at.x - (at.x - current.x) * ratio, y: at.y - (at.y - current.y) * ratio });
  }
  function down(event: PointerEvent<SVGSVGElement>) {
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = local(event);
    pointers.current.set(event.pointerId, point);
    const tileId = (event.target as Element).closest("[data-tile]")?.getAttribute("data-tile") ?? undefined;
    const placeId = (event.target as Element).closest("[data-place]")?.getAttribute("data-place") ?? undefined;
    const presenceId = (event.target as Element).closest("[data-presence-id]")?.getAttribute("data-presence-id") ?? undefined;
    const clusterId = (event.target as Element).closest("[data-cluster-id]")?.getAttribute("data-cluster-id") ?? undefined;
    const values = [...pointers.current.values()];
    gesture.current = { origin: point, view: viewRef.current, moved: false, targetId: placeId, targetTileId: tileId, presenceId, clusterId, tileId: tileEditing ? tileId : undefined, placeId: editing && !tileEditing ? placeId : undefined };
    if (values.length === 2) gesture.current = { origin: { x: (values[0].x + values[1].x) / 2, y: (values[0].y + values[1].y) / 2 },
      distance: Math.hypot(values[0].x - values[1].x, values[0].y - values[1].y), view: viewRef.current, moved: true };
  }
  function move(event: PointerEvent<SVGSVGElement>) {
    const previous = gesture.current;
    if (!pointers.current.has(event.pointerId) || !previous) return;
    const point = local(event);
    pointers.current.set(event.pointerId, point);
    const values = [...pointers.current.values()];
    if (values.length >= 2 && previous.distance) {
      const midpoint = { x: (values[0].x + values[1].x) / 2, y: (values[0].y + values[1].y) / 2 };
      const distance = Math.hypot(values[0].x - values[1].x, values[0].y - values[1].y);
      const minimum = cover ? Math.max(viewport.width / imageBounds.width, viewport.height / imageBounds.height) : .05;
      const scale = Math.max(minimum, Math.min(Math.max(8, minimum * 8), previous.view.scale * distance / previous.distance));
      apply({ scale, x: midpoint.x - (previous.origin.x - previous.view.x) * scale / previous.view.scale,
        y: midpoint.y - (previous.origin.y - previous.view.y) * scale / previous.view.scale });
      return;
    }
    if (previous.distance) return;
    const dx = point.x - previous.origin.x, dy = point.y - previous.origin.y;
    if (Math.hypot(dx, dy) > 5) previous.moved = true;
    if (previous.tileId && previous.moved) {
      const tile = page.tiles.find(item => item.id === previous.tileId);
      if (tile) setMovedTile({ id: tile.id, point: { x: tile.x + dx / previous.view.scale, y: tile.y + dy / previous.view.scale } });
    }
    else if (previous.placeId && previous.moved) setMovedPlace({ id: previous.placeId, point: world(point) });
    else if (previous.moved) apply({ ...previous.view, x: previous.view.x + dx, y: previous.view.y + dy });
  }
  function up(event: PointerEvent<SVGSVGElement>) {
    const previous = gesture.current;
    const point = local(event);
    pointers.current.delete(event.pointerId);
    if (previous?.tileId && previous.moved) {
      const tile = page.tiles.find(item => item.id === previous.tileId);
      if (tile) onTileMove?.(tile.id, { x: tile.x + (point.x - previous.origin.x) / previous.view.scale, y: tile.y + (point.y - previous.origin.y) / previous.view.scale });
      setMovedTile(undefined);
    }
    else if (previous?.placeId && previous.moved && movedPlace) { onMove(movedPlace.id, movedPlace.point); setMovedPlace(undefined); }
    else if (previous && !previous.moved && !previous.distance) {
      if (tileEditing && previous.targetTileId) { onTile?.(previous.targetTileId); gesture.current = undefined; return; }
      if (!editing && previous.presenceId && livePresence) {
        const hit = livePresence.singles.find(e => e.id === previous.presenceId);
        if (hit && onSelectEntity) { onSelectEntity(hit); gesture.current = undefined; return; }
      }
      if (!editing && previous.clusterId && livePresence) {
        const hitCluster = livePresence.clusters.find(c => c.id === previous.clusterId);
        if (hitCluster && onSelectCluster) { onSelectCluster(hitCluster); gesture.current = undefined; return; }
      }
      const target = world(point);
      const place = page.places.find(item => item.id === previous.targetId)
        ?? page.places.find(item => Math.hypot(item.x - target.x, item.y - target.y) * viewRef.current.scale < 30);
      if (place) onPlace(place.id); else onPoint(target);
    }
    if (!pointers.current.size) gesture.current = undefined;
  }
  const bubbleSize = 25 / view.scale;
  function avatar(point: MapPoint, source: string | undefined | null, name: string, key: string, offset = 0) {
    const radius = bubbleSize * .65;
    const x = point.x + offset * radius * 1.65, y = point.y - radius * 2;
    const clipId = `${clipPrefix}-${key.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
    return <g key={key} data-map-avatar={key} aria-label={name}>
      <defs><clipPath id={clipId} clipPathUnits="userSpaceOnUse"><circle cx={x} cy={y} r={radius * .87} /></clipPath></defs>
      <path d={`M ${x - radius / 3} ${y + radius * .7} L ${point.x} ${point.y - 4 / view.scale} L ${x + radius / 3} ${y + radius * .7}`} fill="white" />
      <circle cx={x} cy={y} r={radius} fill="white" stroke="#d4ddd5" strokeWidth={1 / view.scale} />
      <text x={x} y={y + radius * .3} fontSize={radius} textAnchor="middle" fill="#455848">{name.slice(0, 1)}</text>
      {source ? <image href={source} x={x - radius * .87} y={y - radius * .87} width={radius * 1.74} height={radius * 1.74}
        preserveAspectRatio="xMidYMid slice" clipPath={`url(#${clipId})`} onError={event => { event.currentTarget.style.display = "none"; }} /> : null}
    </g>;
  }
  const occupants = new Map<string, Character[]>();
  for (const activity of snapshot?.entries ?? []) {
    const place = placeOnMapPage(atlas, activity.placeId, page.id);
    const character = characters.find(item => item.id === activity.characterId);
    if (place && character) occupants.set(place.id, [...(occupants.get(place.id) ?? []), character]);
  }
  const userPlace = userPlaceId ? placeOnMapPage(atlas, userPlaceId, page.id) : undefined;
  const selectedPlace = selectedId ? display.places.find(item => item.id === selectedId) : undefined;
  const distanceToUser = !travel && userPlaceId && selectedPlace && userPlace && userPlace.id !== selectedPlace.id
    ? calculatePlacesDistance(atlas, userPlaceId, selectedPlace.id)
    : null;
  const pageScaleMeters = getPageScaleMetersPer1000(page);
  const scaleBadgeText = page.vectorLayer?.scaleHint || `全图 ${formatDistanceMeters(pageScaleMeters)}`;
  const useVectorMode = renderMode === "vector" || page.tiles.length === 0;
  const isInteriorPage = Boolean(page.parentPlaceId) || page.vectorLayer?.style === "interior";
  const interiorParentIds = new Set(atlas.pages.map(item => item.parentPlaceId).filter((id): id is string => Boolean(id)));
  const gridPatternId = `${clipPrefix}-grid`;
  const hasAnyContent = page.tiles.length > 0 || page.places.length > 0 || Boolean(page.vectorLayer?.zones.length || page.vectorLayer?.roads.length);
  const regionBadge = page.vectorLayer?.regionLabel
    || (page.parentPlaceId ? `${page.name} · 内部平面` : [atlas.country, atlas.city].filter(Boolean).join(" · ") || atlas.name);

  return <div className="fmap-canvas" ref={frame} data-view-mode={cover ? "cover" : "fit"} data-vector={useVectorMode ? (isInteriorPage ? "interior" : "city") : undefined}>
    {!useVectorMode && !!page.tiles.length && <svg className="fmap-backdrop" aria-hidden="true" viewBox={`${imageBounds.x} ${imageBounds.y} ${imageBounds.width} ${imageBounds.height}`} preserveAspectRatio="xMidYMid slice">
      {[...page.tiles].reverse().map(tile => images[tile.mediaId] && <image key={tile.id} href={images[tile.mediaId]} x={tile.x} y={tile.y} width={tile.width} height={tile.height} preserveAspectRatio="none" />)}
    </svg>}
    <svg className="fmap-svg" role="application" aria-label="可拖动缩放的地图" onPointerDown={down} onPointerMove={move} onPointerUp={up}
      onPointerCancel={event => { pointers.current.delete(event.pointerId); gesture.current = undefined; setMovedPlace(undefined); setMovedTile(undefined); }}
      onWheel={event => zoom(event.deltaY < 0 ? 1.12 : .89, local(event))}>
      <defs>
        <pattern id={gridPatternId} width="80" height="80" patternUnits="userSpaceOnUse">
          <path d="M 80 0 L 0 0 0 80" fill="none" stroke={isInteriorPage ? "#d6dee5" : "#e3dfd2"} strokeWidth="1" />
        </pattern>
      </defs>
      <g transform={`translate(${view.x},${view.y}) scale(${view.scale})`}>
        {useVectorMode && (
          <g className="fmap-vector-layer">
            <rect
              x={bounds.x - 240}
              y={bounds.y - 240}
              width={bounds.width + 480}
              height={bounds.height + 480}
              fill={isInteriorPage ? "#eef3f5" : "#f4f2eb"}
            />
            <rect
              x={bounds.x - 240}
              y={bounds.y - 240}
              width={bounds.width + 480}
              height={bounds.height + 480}
              fill={`url(#${gridPatternId})`}
              opacity={0.75}
            />
            {/* 现代地图 App 区域/公园/水系/室内房间色块 */}
            {(page.vectorLayer?.zones ?? []).map(zone => {
              const style = ZONE_STYLE[zone.kind] ?? ZONE_STYLE.district;
              return (
                <g key={zone.id}>
                  <rect
                    x={zone.x}
                    y={zone.y}
                    width={zone.width}
                    height={zone.height}
                    rx={isInteriorPage ? 12 : 22}
                    fill={style.fill}
                    stroke={style.stroke}
                    strokeWidth={isInteriorPage ? 3 : 2}
                    opacity={isInteriorPage ? 0.96 : 0.85}
                  />
                  <text
                    x={zone.x + zone.width / 2}
                    y={zone.y + (isInteriorPage ? 26 : zone.height / 2 + 5)}
                    fontSize={Math.max(12, Math.min(20, 15 / Math.max(0.45, view.scale * 0.7)))}
                    fontWeight={600}
                    fill={style.text}
                    textAnchor="middle"
                    opacity={0.82}
                  >
                    {zone.name}
                  </text>
                </g>
              );
            })}
            {/* 如果没有显式矢量区域但已有地点，画一个柔和的活动范围底框 */}
            {!(page.vectorLayer?.zones?.length) && display.places.length > 0 && (
              <rect
                x={60}
                y={60}
                width={880}
                height={880}
                rx={28}
                fill={isInteriorPage ? "#ffffffcc" : "#edeae099"}
                stroke={isInteriorPage ? "#c5d1c8" : "#dbd6c8"}
                strokeWidth={2.5}
                strokeDasharray={isInteriorPage ? undefined : "10 8"}
              />
            )}
            {/* 道路 / 河流 / 地铁线 / 走廊双层描边 */}
            {(page.vectorLayer?.roads ?? []).map(road => {
              const style = ROAD_STYLE[road.kind] ?? ROAD_STYLE.avenue;
              const pts = road.points.map(p => `${p.x},${p.y}`).join(" ");
              const mid = road.points[Math.floor(road.points.length / 2)] ?? road.points[0];
              return (
                <g key={road.id}>
                  <polyline
                    points={pts}
                    fill="none"
                    stroke={style.outer}
                    strokeWidth={style.width + 3}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <polyline
                    points={pts}
                    fill="none"
                    stroke={style.inner}
                    strokeWidth={style.width}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeDasharray={style.dash}
                  />
                  {road.name && mid && (
                    <g>
                      <rect
                        x={mid.x - Math.max(24, road.name.length * 6.5)}
                        y={mid.y - 11}
                        width={Math.max(48, road.name.length * 13)}
                        height={20}
                        rx={8}
                        fill="#ffffffdf"
                        stroke="#dcd8ce"
                        strokeWidth={1}
                      />
                      <text x={mid.x} y={mid.y + 3} fontSize={11} fill="#636b65" textAnchor="middle">{road.name}</text>
                    </g>
                  )}
                </g>
              );
            })}
          </g>
        )}

        {!useVectorMode && [...visibleTiles].reverse().map((tile, index) => <g key={tile.id} data-tile={tile.id}
          role={tileEditing ? "button" : undefined} tabIndex={tileEditing ? 0 : undefined} aria-label={tileEditing ? `选择${tile.name || `图块${index + 1}`}` : undefined}
          onKeyDown={event => { if (tileEditing && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); onTile?.(tile.id); } }}>
          {images[tile.mediaId] && <image href={images[tile.mediaId]} x={tile.x} y={tile.y} width={tile.width} height={tile.height} preserveAspectRatio="none" />}
          {tileEditing && <rect x={tile.x} y={tile.y} width={tile.width} height={tile.height} fill="transparent" stroke={selectedTileId === tile.id ? "#bd7044" : "#ffffffbb"} strokeWidth={(selectedTileId === tile.id ? 4 : 2) / view.scale} />}
        </g>)}
        {travel?.paths.map((path, index) => <polyline data-travel-path key={index} points={path.points.map(point => `${point.x},${point.y}`).join(" ")}
          fill="none" stroke="#3d7850" strokeWidth={4 / view.scale} strokeDasharray={travel.dashed ? `${8 / view.scale} ${6 / view.scale}` : undefined} />)}
        {distanceToUser && userPlace && selectedPlace && (
          <g className="fmap-measure-line" pointerEvents="none">
            <line
              x1={userPlace.x}
              y1={userPlace.y}
              x2={selectedPlace.x}
              y2={selectedPlace.y}
              stroke="#3b82c4"
              strokeWidth={2.2 / view.scale}
              strokeDasharray={`${6 / view.scale} ${5 / view.scale}`}
              opacity={0.85}
            />
            {(() => {
              const midX = (userPlace.x + selectedPlace.x) / 2;
              const midY = (userPlace.y + selectedPlace.y) / 2;
              const textStr = `距你 ${distanceToUser.text}`;
              const pillW = Math.max(76, textStr.length * 9.5 + 16) / view.scale;
              const pillH = 22 / view.scale;
              return (
                <g>
                  <rect
                    x={midX - pillW / 2}
                    y={midY - pillH / 2}
                    width={pillW}
                    height={pillH}
                    rx={11 / view.scale}
                    fill="#2b5f8ff0"
                    stroke="#ffffff"
                    strokeWidth={1.2 / view.scale}
                  />
                  <text
                    x={midX}
                    y={midY + 4 / view.scale}
                    fontSize={10.5 / view.scale}
                    fontWeight={600}
                    fill="#ffffff"
                    textAnchor="middle"
                  >
                    {textStr}
                  </text>
                </g>
              );
            })()}
          </g>
        )}
        {!tileEditing && display.places.map(original => {
          const place = movedPlace?.id === original.id ? { ...original, ...movedPlace.point } : original;
          const members = occupants.get(place.id) ?? [];
          const pinColor = PLACE_CATEGORY_COLORS[place.category ?? (isInteriorPage ? "room" : "other")] ?? "#5c785f";
          const hasInterior = interiorParentIds.has(place.id);
          const isSelected = selectedId === place.id;
          const labelText = `${place.source === "calendar" ? "📅 " : ""}${place.name}${page.entryPlaceId === place.id ? " · 入口" : ""}${hasInterior ? " ↗" : ""}`;
          const labelW = Math.max(58, labelText.length * 11.2 + 16) / view.scale;
          const labelH = 25 / view.scale;
          return <g key={place.id} data-place={place.id} role="button" tabIndex={0} aria-label={place.name}
            onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onPlace(place.id); } }}>
            {isSelected && (
              <circle cx={place.x} cy={place.y} r={19 / view.scale} fill={pinColor} opacity={0.18} />
            )}
            <circle cx={place.x} cy={place.y} r={(isSelected ? 11.5 : 8.5) / view.scale} fill={isSelected ? pinColor : "#ffffff"}
              stroke={pinColor} strokeWidth={(isSelected ? 3 : 2.5) / view.scale} />
            {!isSelected && <circle cx={place.x} cy={place.y} r={3.4 / view.scale} fill={pinColor} />}
            <rect x={place.x - labelW / 2} y={place.y + 13 / view.scale}
              width={labelW} height={labelH} rx={10 / view.scale}
              fill={isSelected ? "#26352b" : "#fffffff2"}
              stroke={isSelected ? pinColor : "#d8dfd6"}
              strokeWidth={1 / view.scale} />
            <text x={place.x} y={place.y + 29.5 / view.scale} fontSize={11.5 / view.scale} fontWeight={isSelected ? 600 : 500}
              fill={isSelected ? "#ffffff" : "#26352b"} textAnchor="middle">{labelText}</text>
            {isSelected && (place.district || place.address) && (
              <text x={place.x} y={place.y + 49 / view.scale} fontSize={10 / view.scale} fill="#5c6c61" textAnchor="middle">
                {[place.district, place.address].filter(Boolean).join(" · ").slice(0, 28)}
              </text>
            )}
            {!travel && !livePresence && members.map((member, index) => avatar(place, member.avatar, member.name, member.id, index - (members.length - 1) / 2))}
          </g>;
        })}
        {/* 阶段 B：实时派生头像层（平滑移动过渡 + 移动轨迹 + 固定/主要 NPC 徽标 + 同屏上限聚合簇） */}
        {!travel && !tileEditing && livePresence && (
          <g className="fmap-live-presence">
            {livePresence.singles.map(entity => (
              entity.isMoving && entity.moveRoute && entity.moveRoute.length >= 2 ? (
                <polyline
                  key={`route-${entity.id}`}
                  data-live-route={entity.id}
                  points={entity.moveRoute.map(p => `${p.x},${p.y}`).join(" ")}
                  fill="none"
                  stroke={entity.kind === "major_npc" ? "#7b63a8" : "#3d7850"}
                  strokeWidth={2.5 / view.scale}
                  strokeDasharray={`${7 / view.scale} ${5 / view.scale}`}
                  opacity={0.72}
                  pointerEvents="none"
                />
              ) : null
            ))}
            {(() => {
              // 同地点多个独立头像时轻微错开偏移
              const placeOffsets = new Map<string, number>();
              const placeTotals = new Map<string, number>();
              for (const entity of livePresence.singles) {
                if (!entity.isMoving && entity.placeId) {
                  placeTotals.set(entity.placeId, (placeTotals.get(entity.placeId) ?? 0) + 1);
                }
              }
              return livePresence.singles.map(entity => {
                const isNpc = entity.kind === "fixed_npc" || entity.kind === "major_npc";
                const baseRadius = bubbleSize * 0.65;
                const radius = isNpc ? bubbleSize * 0.5 : baseRadius;
                let offset = 0;
                if (!entity.isMoving && entity.placeId) {
                  const idx = placeOffsets.get(entity.placeId) ?? 0;
                  const total = placeTotals.get(entity.placeId) ?? 1;
                  placeOffsets.set(entity.placeId, idx + 1);
                  offset = idx - (total - 1) / 2;
                }
                const tx = entity.point.x + offset * baseRadius * 1.55;
                const ty = entity.point.y - (isNpc ? radius * 2.15 : radius * 2);
                const clipId = `${clipPrefix}-live-${entity.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
                const ringColor = entity.kind === "fixed_npc"
                  ? "#c97a4b"
                  : entity.kind === "major_npc"
                    ? "#7862a8"
                    : entity.isMoving
                      ? "#3d7850"
                      : "#d4ddd5";
                const badgeText = entity.kind === "fixed_npc"
                  ? "固"
                  : entity.kind === "major_npc"
                    ? "NPC"
                    : entity.isMoving
                      ? "行"
                      : "";
                const npcShortLabel = isNpc ? entity.name.slice(0, 4) : "";
                const npcPillW = npcShortLabel ? Math.max(radius * 2.2, (npcShortLabel.length * 8.5 + 10) / view.scale) : 0;
                const npcPillH = 14 / view.scale;
                return (
                  <g
                    key={`live-${entity.id}`}
                    data-presence-id={entity.id}
                    data-presence-kind={entity.kind}
                    data-map-avatar={entity.id}
                    role="button"
                    tabIndex={0}
                    aria-label={`${entity.name} · ${entity.activity}`}
                    style={{
                      transform: `translate(${tx}px, ${ty}px)`,
                      transition: "transform 1.15s linear",
                      cursor: "pointer",
                    }}
                    opacity={isNpc ? 0.94 : 1}
                    onKeyDown={event => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        onSelectEntity?.(entity);
                      }
                    }}
                  >
                    <defs>
                      <clipPath id={clipId} clipPathUnits="userSpaceOnUse">
                        <circle cx={0} cy={0} r={radius * 0.86} />
                      </clipPath>
                    </defs>
                    <path d={`M ${-radius / 3} ${radius * 0.7} L 0 ${radius * 1.72} L ${radius / 3} ${radius * 0.7}`} fill={isNpc ? "#fdfcfa" : "white"} />
                    <circle
                      cx={0}
                      cy={0}
                      r={radius}
                      fill={isNpc ? "#fdfcfa" : "white"}
                      stroke={ringColor}
                      strokeWidth={(isNpc ? 1.8 : entity.isMoving ? 2.2 : 1.2) / view.scale}
                      strokeDasharray={entity.kind === "fixed_npc" ? `${3.5 / view.scale} ${2 / view.scale}` : undefined}
                    />
                    <text x={0} y={radius * 0.32} fontSize={radius * 0.92} textAnchor="middle" fill={isNpc ? ringColor : "#455848"}>{entity.name.slice(0, 1)}</text>
                    {entity.avatar ? (
                      <image
                        href={entity.avatar}
                        x={-radius * 0.86}
                        y={-radius * 0.86}
                        width={radius * 1.72}
                        height={radius * 1.72}
                        preserveAspectRatio="xMidYMid slice"
                        clipPath={`url(#${clipId})`}
                        onError={event => { event.currentTarget.style.display = "none"; }}
                      />
                    ) : null}
                    {badgeText ? (
                      <g transform={`translate(${radius * 0.72}, ${-radius * 0.72})`}>
                        <circle cx={0} cy={0} r={radius * (isNpc ? 0.46 : 0.44)} fill={ringColor} stroke="#ffffff" strokeWidth={1 / view.scale} />
                        <text x={0} y={radius * 0.16} fontSize={radius * (badgeText.length > 1 ? 0.34 : 0.44)} fontWeight={700} fill="#ffffff" textAnchor="middle">{badgeText}</text>
                      </g>
                    ) : null}
                    {isNpc && npcShortLabel && (
                      <g transform={`translate(0, ${-radius - npcPillH * 0.65})`} pointerEvents="none">
                        <rect
                          x={-npcPillW / 2}
                          y={-npcPillH / 2}
                          width={npcPillW}
                          height={npcPillH}
                          rx={npcPillH / 2}
                          fill="#ffffffeb"
                          stroke={ringColor}
                          strokeWidth={0.8 / view.scale}
                        />
                        <text x={0} y={3 / view.scale} fontSize={8.5 / view.scale} fontWeight={600} fill={ringColor} textAnchor="middle">
                          {npcShortLabel}
                        </text>
                      </g>
                    )}
                  </g>
                );
              });
            })()}
            {livePresence.clusters.map(cluster => {
              const lead = cluster.members[0];
              if (!lead) return null;
              const radius = bubbleSize * 0.7;
              const tx = cluster.point.x;
              const ty = cluster.point.y - radius * 2;
              const clipId = `${clipPrefix}-cluster-${cluster.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
              return (
                <g
                  key={cluster.id}
                  data-cluster-id={cluster.id}
                  role="button"
                  tabIndex={0}
                  aria-label={`${cluster.placeName || "聚合地点"}共 ${cluster.members.length} 人`}
                  style={{
                    transform: `translate(${tx}px, ${ty}px)`,
                    transition: "transform 0.6s ease-out",
                    cursor: "pointer",
                  }}
                  onKeyDown={event => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onSelectCluster?.(cluster);
                    }
                  }}
                >
                  <defs>
                    <clipPath id={clipId} clipPathUnits="userSpaceOnUse">
                      <circle cx={0} cy={0} r={radius * 0.87} />
                    </clipPath>
                  </defs>
                  <path d={`M ${-radius / 3} ${radius * 0.7} L 0 ${radius * 1.75} L ${radius / 3} ${radius * 0.7}`} fill="white" />
                  <circle cx={0} cy={0} r={radius} fill="white" stroke="#2b5f8f" strokeWidth={2.2 / view.scale} />
                  <text x={0} y={radius * 0.32} fontSize={radius * 0.9} textAnchor="middle" fill="#455848">{lead.name.slice(0, 1)}</text>
                  {lead.avatar ? (
                    <image
                      href={lead.avatar}
                      x={-radius * 0.87}
                      y={-radius * 0.87}
                      width={radius * 1.74}
                      height={radius * 1.74}
                      preserveAspectRatio="xMidYMid slice"
                      clipPath={`url(#${clipId})`}
                      onError={event => { event.currentTarget.style.display = "none"; }}
                    />
                  ) : null}
                  <g transform={`translate(${radius * 0.75}, ${-radius * 0.72})`}>
                    <circle cx={0} cy={0} r={radius * 0.5} fill="#2b5f8f" stroke="#ffffff" strokeWidth={1.2 / view.scale} />
                    <text x={0} y={radius * 0.18} fontSize={radius * 0.48} fontWeight={700} fill="#ffffff" textAnchor="middle">+{cluster.members.length}</text>
                  </g>
                </g>
              );
            })}
          </g>
        )}
        {!travel && userPlace && avatar({ x: userPlace.x + 30 / view.scale, y: userPlace.y }, userAvatar, userName, "user")}
        {travel?.paths.map((path, index) => avatar(routePoint(path.points, path.progress), path.character ? path.character.avatar : userAvatar,
          path.character?.name ?? userName, `travel-${index}`, index))}
      </g>
    </svg>
    {hasAnyContent && (
      <div className="fmap-vector-badge" aria-label="地图模式信息">
        <span>{atlas.isForeign ? "✈️ " : isInteriorPage ? "🏠 " : "🗺️ "}{regionBadge}</span>
        <small>{scaleBadgeText}</small>
      </div>
    )}
    {!hasAnyContent && <div className="fmap-empty">{isInteriorPage ? "点击上方按钮一键按现实结构生成内部地图，或在编辑模式手动添加房间" : "点下方「生成地图」生成纯文本矢量地图（无需生图 API）或图片底图"}</div>}
    {viewError && <div className="fmap-view-error" role="alert">{viewError}</div>}
    <div className="fmap-zoom"><button type="button" aria-label="放大地图" onClick={() => zoom(1.3)}>＋</button>
      <button type="button" aria-label="缩小地图" onClick={() => zoom(1 / 1.3)}>－</button>
      <button type="button" aria-pressed={!cover} onClick={() => chooseMode(false)}>全图</button>
      <button type="button" aria-pressed={cover} onClick={() => chooseMode(true)}>铺满</button></div>
  </div>;
}
