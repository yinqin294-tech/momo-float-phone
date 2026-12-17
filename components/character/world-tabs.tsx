"use client";

// 世界卷宗 tab 条 + 卷宗编辑 sheet + 新建卷宗 sheet
// 视觉隐喻：每个世界 = 一份牛皮纸案卷，激活的 tab 是「翻开的那份」，
// 与画布纸面连成一体；编辑模式下拍立得可以拖到 tab 上「归档」进别的世界。

import { useState } from "react";
import {
  CITY_DISTANCE_LABELS,
  DEFAULT_CHARACTER_WORLD_DISPLAY_NAME,
  DEFAULT_CHARACTER_WORLD_ID,
  getCharacterWorldDisplayName,
  getCityDistanceLevel,
  setCityDistanceLevel,
  type CharacterWorldGroup,
  type CityDistanceLevel,
} from "@/lib/character-world-storage";

export function WorldTabStrip({
  groups,
  currentWorldId,
  memberCounts,
  dropTargetWorldId,
  onSelect,
  onOpenEditor,
  onOpenCreate,
}: {
  groups: CharacterWorldGroup[];
  currentWorldId: string;
  memberCounts: Map<string, number>;
  /** 拖拽拍立得悬停中的 tab（高亮为可归档状态） */
  dropTargetWorldId: string | null;
  onSelect: (worldId: string) => void;
  /** 再次点按当前激活的 tab → 打开卷宗编辑 */
  onOpenEditor: () => void;
  onOpenCreate: () => void;
}) {
  return (
    <div className="wt-strip" role="tablist" aria-label="世界卷宗">
      {groups.map(group => {
        const active = group.id === currentWorldId;
        const dropping = group.id === dropTargetWorldId;
        return (
          <button
            key={group.id}
            type="button"
            role="tab"
            aria-selected={active}
            data-world-tab-id={group.id}
            className={`wt-tab ${active ? "wt-tab-active" : ""} ${dropping ? "wt-tab-drop" : ""}`}
            onClick={() => (active ? onOpenEditor() : onSelect(group.id))}
            title={active ? "点按编辑这份城市卷宗" : `打开「${getCharacterWorldDisplayName(group)}」`}
          >
            <span className="wt-tab-name">{getCharacterWorldDisplayName(group)}</span>
            <span className="wt-tab-count">{memberCounts.get(group.id) ?? 0}</span>
            {active && <span className="wt-tab-edit" aria-hidden>✎</span>}
          </button>
        );
      })}
      <button type="button" className="wt-tab wt-tab-new" onClick={onOpenCreate} aria-label="新建世界">
        ＋
      </button>
    </div>
  );
}

/** 卷宗编辑：城市显示名 / 改名 / 世界观描述 / 城市间距离等级 / 删除（角色并回默认世界） */
export function WorldCaseSheet({
  group,
  allGroups = [],
  onRename,
  onUpdateDisplayName,
  onUpdateDescription,
  onDelete,
  onClose,
}: {
  group: CharacterWorldGroup;
  allGroups?: CharacterWorldGroup[];
  onRename: (name: string) => void;
  onUpdateDisplayName?: (displayName: string) => void;
  onUpdateDescription: (description: string) => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  const isDefault = group.id === DEFAULT_CHARACTER_WORLD_ID;
  const [name, setName] = useState(group.name);
  const [displayName, setDisplayName] = useState(getCharacterWorldDisplayName(group));
  const [description, setDescription] = useState(group.description);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [distTick, setDistTick] = useState(0);
  const otherGroups = allGroups.filter(item => item.id !== group.id);

  const save = () => {
    if (isDefault) {
      const nextDisplay = displayName.trim() || DEFAULT_CHARACTER_WORLD_DISPLAY_NAME;
      if (nextDisplay !== getCharacterWorldDisplayName(group)) {
        onUpdateDisplayName?.(nextDisplay);
      }
    } else {
      if (name.trim() && name.trim() !== group.name) onRename(name.trim());
    }
    if (description.trim() !== group.description) onUpdateDescription(description.trim());
    onClose();
  };

  return (
    <div className="wt-modal" onClick={save}>
      <div className="wt-paper" onClick={e => e.stopPropagation()} style={{ maxHeight: "82vh", overflowY: "auto" }}>
        <div className="wt-paper-tape" aria-hidden />
        <div className="wt-paper-kicker">CITY / CASE FILE</div>
        {isDefault ? (
          <>
            <label className="wt-paper-label">城市显示名（不影响内部默认世界标识）</label>
            <input
              className="wt-paper-input"
              value={displayName}
              onChange={e => setDisplayName(e.target.value)}
              placeholder={DEFAULT_CHARACTER_WORLD_DISPLAY_NAME}
            />
            <p className="wt-paper-hint">内部标识固定为「默认世界（world_default）」不可删除；界面对外展示将使用上方显示名（默认「{DEFAULT_CHARACTER_WORLD_DISPLAY_NAME}」）。</p>
          </>
        ) : (
          <>
            <label className="wt-paper-label">城市 / 卷宗名称</label>
            <input
              className="wt-paper-input"
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder="例如：B 市 / 港城"
            />
          </>
        )}
        <label className="wt-paper-label">城市/世界观描述（会注入该城市所有角色的上下文）</label>
        <textarea
          className="wt-paper-textarea"
          value={description}
          onChange={e => setDescription(e.target.value)}
          placeholder="写下这座城市的背景、时代、阵营边界、共同常识或角色互动前提…"
        />
        {otherGroups.length > 0 && (
          <div style={{ marginTop: 10 }}>
            <label className="wt-paper-label">与其他城市的距离等级（用于物流、情报与出行）</label>
            <div className="flex flex-col gap-1.5" data-dist-tick={distTick}>
              {otherGroups.map(other => {
                const currentLevel = getCityDistanceLevel(group.id, other.id);
                return (
                  <div key={other.id} className="flex items-center justify-between gap-2 text-[12px]">
                    <span className="truncate font-semibold">{getCharacterWorldDisplayName(other)}</span>
                    <div className="flex items-center gap-1 shrink-0">
                      {(["adjacent", "cross_region", "long_distance"] as CityDistanceLevel[]).map(level => (
                        <button
                          key={level}
                          type="button"
                          className={`wt-btn wt-btn-small ${currentLevel === level ? "wt-btn-primary" : ""}`}
                          onClick={() => {
                            setCityDistanceLevel(group.id, other.id, level);
                            setDistTick(v => v + 1);
                          }}
                        >
                          {CITY_DISTANCE_LABELS[level]}
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
        <div className="wt-paper-actions">
          {!isDefault && (
            confirmDelete ? (
              <>
                <span className="wt-paper-confirm">确认删除？角色将并回默认世界</span>
                <button type="button" className="wt-btn wt-btn-danger" onClick={onDelete}>删除</button>
                <button type="button" className="wt-btn" onClick={() => setConfirmDelete(false)}>取消</button>
              </>
            ) : (
              <button type="button" className="wt-btn wt-btn-danger" onClick={() => setConfirmDelete(true)}>删除卷宗</button>
            )
          )}
          <span className="wt-paper-spacer" />
          <button type="button" className="wt-btn wt-btn-primary" onClick={save}>完成</button>
        </div>
      </div>
    </div>
  );
}

/** 新建卷宗 */
export function NewWorldSheet({
  onCreate,
  onClose,
}: {
  onCreate: (name: string) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const submit = () => {
    if (!name.trim()) return;
    onCreate(name.trim());
  };
  return (
    <div className="wt-modal" onClick={onClose}>
      <div className="wt-paper" onClick={e => e.stopPropagation()}>
        <div className="wt-paper-tape" aria-hidden />
        <div className="wt-paper-kicker">NEW CASE</div>
        <label className="wt-paper-label">新卷宗名称</label>
        <input
          className="wt-paper-input"
          value={name}
          autoFocus
          onChange={e => setName(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter") submit(); }}
          placeholder="例如：现代都市 / 仙侠界"
        />
        <div className="wt-paper-actions">
          <button type="button" className="wt-btn" onClick={onClose}>取消</button>
          <span className="wt-paper-spacer" />
          <button type="button" className="wt-btn wt-btn-primary" disabled={!name.trim()} onClick={submit}>建立</button>
        </div>
      </div>
    </div>
  );
}
