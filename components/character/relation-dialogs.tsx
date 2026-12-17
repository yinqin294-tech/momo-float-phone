"use client";

// 画布拉线的两个纸片风弹窗：
// RelationLinkDialog —— 点照片A→照片B后输入关系标签
// RelationPairSheet —— 点线上标签，逐条查看/删除两人之间的关系

import { useMemo, useState } from "react";
import {
  CITY_DISTANCE_LABELS,
  getCharacterWorldDisplayName,
  getCityDistanceLevel,
  type CharacterWorldGroup,
  type CharacterWorldRelation,
} from "@/lib/character-world-storage";

export function RelationLinkDialog({
  fromName,
  toName,
  onConfirm,
  onCancel,
}: {
  fromName: string;
  toName: string;
  onConfirm: (label: string) => void;
  onCancel: () => void;
}) {
  const [label, setLabel] = useState("");
  const submit = () => {
    if (!label.trim()) return;
    onConfirm(label.trim());
  };
  return (
    <div className="wt-modal" onClick={onCancel}>
      <div className="wt-paper" onClick={e => e.stopPropagation()}>
        <div className="wt-paper-tape" aria-hidden />
        <div className="wt-paper-kicker">RED STRING</div>
        <div className="wt-relation-row">
          <strong>{fromName}</strong>
          <span className="wt-relation-dash">是</span>
          <strong>{toName}</strong>
          <span className="wt-relation-dash">的…</span>
        </div>
        <input
          className="wt-paper-input"
          value={label}
          onChange={e => setLabel(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter") submit(); }}
          placeholder="如：哥哥 / 宿敌 / 上司"
        />
        <div className="wt-paper-actions">
          <button type="button" className="wt-btn" onClick={onCancel}>取消</button>
          <span className="wt-paper-spacer" />
          <button type="button" className="wt-btn wt-btn-primary" disabled={!label.trim()} onClick={submit}>牵线</button>
        </div>
      </div>
    </div>
  );
}

export function RelationPairSheet({
  relations,
  nameById,
  onDelete,
  onClose,
}: {
  /** 这对角色之间的全部关系（两个方向都算） */
  relations: CharacterWorldRelation[];
  nameById: Map<string, string>;
  onDelete: (relationId: string) => void;
  onClose: () => void;
}) {
  return (
    <div className="wt-modal" onClick={onClose}>
      <div className="wt-paper" onClick={e => e.stopPropagation()}>
        <div className="wt-paper-tape" aria-hidden />
        <div className="wt-paper-kicker">RELATIONS</div>
        {relations.length === 0 ? (
          <p className="wt-paper-hint">这两人之间已经没有关系线了。</p>
        ) : (
          <ul className="wt-relation-list">
            {relations.map(relation => (
              <li key={relation.id} className="wt-relation-item">
                <span className="wt-relation-text">
                  {nameById.get(relation.fromCharacterId) ?? "?"}
                  是{nameById.get(relation.toCharacterId) ?? "?"}的
                  「{relation.label}」
                </span>
                <button
                  type="button"
                  className="wt-btn wt-btn-danger wt-btn-small"
                  onClick={() => onDelete(relation.id)}
                  aria-label="删除这条关系"
                >
                  剪断
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="wt-paper-actions">
          <span className="wt-paper-spacer" />
          <button type="button" className="wt-btn wt-btn-primary" onClick={onClose}>完成</button>
        </div>
      </div>
    </div>
  );
}

export type CrossWorldNodeOption = {
  id: string;
  name: string;
  worldId: string | null;
  worldName: string;
  isUser?: boolean;
};

/** 阶段 D：跨城市关系连线管理弹窗（创建跨城连线 + 查看/剪断本城涉及的全部跨城连线） */
export function CrossWorldRelationModal({
  currentWorld,
  allWorlds,
  localNodes,
  otherCityNodes,
  crossRelations,
  nameById,
  worldByNodeId,
  onAdd,
  onDelete,
  onClose,
}: {
  currentWorld: CharacterWorldGroup;
  allWorlds: CharacterWorldGroup[];
  localNodes: CrossWorldNodeOption[];
  otherCityNodes: CrossWorldNodeOption[];
  crossRelations: CharacterWorldRelation[];
  nameById: Map<string, string>;
  worldByNodeId: Map<string, CharacterWorldGroup>;
  onAdd: (fromId: string, toId: string, label: string) => void;
  onDelete: (relationId: string) => void;
  onClose: () => void;
}) {
  const [fromId, setFromId] = useState(localNodes[0]?.id ?? "");
  const [targetWorldFilter, setTargetWorldFilter] = useState<string>("all");
  const filteredTargets = useMemo(() => {
    if (targetWorldFilter === "all") return otherCityNodes;
    return otherCityNodes.filter(n => n.worldId === targetWorldFilter);
  }, [otherCityNodes, targetWorldFilter]);
  const [toId, setToId] = useState(otherCityNodes[0]?.id ?? "");
  const effectiveToId = filteredTargets.some(n => n.id === toId) ? toId : (filteredTargets[0]?.id ?? "");
  const [label, setLabel] = useState("");
  const otherWorlds = allWorlds.filter(w => w.id !== currentWorld.id);

  const canSubmit = Boolean(fromId && effectiveToId && fromId !== effectiveToId && label.trim());

  const handleSubmit = () => {
    if (!canSubmit) return;
    onAdd(fromId, effectiveToId, label.trim());
    setLabel("");
  };

  return (
    <div className="wt-modal" onClick={onClose}>
      <div className="wt-paper" onClick={e => e.stopPropagation()} style={{ maxHeight: "84vh", overflowY: "auto" }}>
        <div className="wt-paper-tape" aria-hidden />
        <div className="wt-paper-kicker">CROSS-CITY STRING</div>
        <div className="text-[13px] font-bold mb-2">
          跨城市关系连线 · {getCharacterWorldDisplayName(currentWorld)}
        </div>

        {localNodes.length === 0 || otherCityNodes.length === 0 ? (
          <p className="wt-paper-hint">
            需要至少两个城市各自拥有角色（或用户节点）后，才可建立跨城市连线。
          </p>
        ) : (
          <div className="flex flex-col gap-2 mb-3">
            <label className="wt-paper-label">起点（本城角色 / 用户）</label>
            <select className="wt-paper-input" value={fromId} onChange={e => setFromId(e.target.value)}>
              {localNodes.map(n => (
                <option key={n.id} value={n.id}>
                  {n.name}{n.isUser ? "（用户）" : ""}
                </option>
              ))}
            </select>

            {otherWorlds.length > 1 && (
              <>
                <label className="wt-paper-label">筛选目标城市</label>
                <select
                  className="wt-paper-input"
                  value={targetWorldFilter}
                  onChange={e => setTargetWorldFilter(e.target.value)}
                >
                  <option value="all">全部其他城市</option>
                  {otherWorlds.map(w => {
                    const dist = getCityDistanceLevel(currentWorld.id, w.id);
                    const distLabel = dist === "same" ? "同城" : CITY_DISTANCE_LABELS[dist];
                    return (
                      <option key={w.id} value={w.id}>
                        {getCharacterWorldDisplayName(w)}（{distLabel}）
                      </option>
                    );
                  })}
                </select>
              </>
            )}

            <label className="wt-paper-label">目标（其他城市角色）</label>
            <select
              className="wt-paper-input"
              value={effectiveToId}
              onChange={e => setToId(e.target.value)}
            >
              {filteredTargets.map(n => (
                <option key={n.id} value={n.id}>
                  [{n.worldName}] {n.name}
                </option>
              ))}
            </select>

            <label className="wt-paper-label">关系标签（起点是目标的…）</label>
            <input
              className="wt-paper-input"
              value={label}
              onChange={e => setLabel(e.target.value)}
              onKeyDown={e => { if (e.key === "Enter") handleSubmit(); }}
              placeholder="如：异地恋人 / 线人 / 上级 / 旧友"
            />
            <button
              type="button"
              className="wt-btn wt-btn-primary"
              disabled={!canSubmit}
              onClick={handleSubmit}
            >
              建立跨城连线
            </button>
          </div>
        )}

        <label className="wt-paper-label">本城已建立的跨城连线（{crossRelations.length}）</label>
        {crossRelations.length === 0 ? (
          <p className="wt-paper-hint">暂无跨城市关系连线。</p>
        ) : (
          <ul className="wt-relation-list">
            {crossRelations.map(rel => {
              const fromWorld = worldByNodeId.get(rel.fromCharacterId);
              const toWorld = worldByNodeId.get(rel.toCharacterId);
              const dist = fromWorld && toWorld && fromWorld.id !== toWorld.id
                ? getCityDistanceLevel(fromWorld.id, toWorld.id)
                : null;
              const distTag = dist && dist !== "same" ? ` · ${CITY_DISTANCE_LABELS[dist]}` : "";
              return (
                <li key={rel.id} className="wt-relation-item">
                  <span className="wt-relation-text">
                    {nameById.get(rel.fromCharacterId) ?? "?"}
                    {fromWorld ? `(${getCharacterWorldDisplayName(fromWorld)})` : ""}
                    是
                    {nameById.get(rel.toCharacterId) ?? "?"}
                    {toWorld ? `(${getCharacterWorldDisplayName(toWorld)})` : ""}
                    的「{rel.label}」{distTag}
                  </span>
                  <button
                    type="button"
                    className="wt-btn wt-btn-danger wt-btn-small"
                    onClick={() => onDelete(rel.id)}
                    aria-label="剪断跨城关系"
                  >
                    剪断
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        <div className="wt-paper-actions">
          <span className="wt-paper-spacer" />
          <button type="button" className="wt-btn wt-btn-primary" onClick={onClose}>完成</button>
        </div>
      </div>
    </div>
  );
}
