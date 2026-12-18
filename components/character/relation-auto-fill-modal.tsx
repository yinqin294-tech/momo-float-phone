"use client";

// 「一键补齐关联」配置与预览确认弹窗（沿用角色 APP 纸片卷宗风 wt-modal / wt-paper）

import { useEffect, useMemo, useRef, useState } from "react";
import {
  generateAutoFillRelations,
  type AutoFillRelationCandidate,
  type AutoFillRelationResult,
  type RelationAutoFillScope,
} from "@/lib/character-relation-autofill";
import {
  batchAppendCharacterWorldRelations,
  getCharacterWorldDisplayName,
  type BatchRelationAppendResult,
  type CharacterWorldGroup,
} from "@/lib/character-world-storage";

type EditableCandidate = AutoFillRelationCandidate & {
  selected: boolean;
};

type ModalPhase = "config" | "loading" | "preview" | "error";

export function RelationAutoFillModal({
  currentWorld,
  allWorlds,
  totalCharacterCount,
  onApplied,
  onClose,
}: {
  currentWorld: CharacterWorldGroup;
  allWorlds: CharacterWorldGroup[];
  totalCharacterCount: number;
  onApplied: (result: BatchRelationAppendResult) => void;
  onClose: () => void;
}) {
  const hasMultiCities = allWorlds.length > 1;
  const currentWorldName = getCharacterWorldDisplayName(currentWorld);

  const [scope, setScope] = useState<RelationAutoFillScope>("current_city");
  const [includeUserRelations, setIncludeUserRelations] = useState(true);
  const [phase, setPhase] = useState<ModalPhase>("config");
  const [errorMessage, setErrorMessage] = useState("");
  const [result, setResult] = useState<AutoFillRelationResult | null>(null);
  const [items, setItems] = useState<EditableCandidate[]>([]);

  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const selectedItems = useMemo(
    () => items.filter(item => item.selected),
    [items],
  );
  const hasEmptySelectedLabel = useMemo(
    () => selectedItems.some(item => !item.label.trim()),
    [selectedItems],
  );
  const localCandidateCount = useMemo(
    () => items.filter(item => !item.isCrossWorld).length,
    [items],
  );
  const crossCandidateCount = useMemo(
    () => items.filter(item => item.isCrossWorld).length,
    [items],
  );
  const allSelected = items.length > 0 && selectedItems.length === items.length;

  const handleClose = () => {
    abortRef.current?.abort();
    onClose();
  };

  const handleStartAnalysis = async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setPhase("loading");
    setErrorMessage("");
    setResult(null);
    setItems([]);

    try {
      const res = await generateAutoFillRelations({
        scope: hasMultiCities ? scope : "current_city",
        currentWorldId: currentWorld.id,
        includeUserRelations,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setResult(res);
      setItems(res.candidates.map(c => ({ ...c, selected: true })));
      setPhase("preview");
    } catch (err) {
      if (controller.signal.aborted) {
        setPhase("config");
        return;
      }
      const message = err instanceof Error && err.message
        ? err.message
        : "补齐关联分析失败，请检查 API 配置或稍后重试。";
      setErrorMessage(message);
      setPhase("error");
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
    }
  };

  const handleCancelLoading = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setPhase("config");
  };

  const handleToggleItem = (id: string) => {
    setItems(prev => prev.map(item => (
      item.id === id ? { ...item, selected: !item.selected } : item
    )));
  };

  const handleToggleAll = () => {
    const nextSelected = !allSelected;
    setItems(prev => prev.map(item => ({ ...item, selected: nextSelected })));
  };

  const handleLabelChange = (id: string, nextLabel: string) => {
    setItems(prev => prev.map(item => (
      item.id === id ? { ...item, label: nextLabel } : item
    )));
  };

  const handleConfirmWrite = () => {
    if (selectedItems.length === 0 || hasEmptySelectedLabel) return;
    const appendResult = batchAppendCharacterWorldRelations(
      selectedItems.map(item => ({
        fromNodeId: item.fromNodeId,
        toNodeId: item.toNodeId,
        label: item.label.trim(),
      })),
    );
    onApplied(appendResult);
  };

  return (
    <div className="wt-modal" onClick={handleClose}>
      <div
        className="wt-paper wt-autofill-paper"
        onClick={e => e.stopPropagation()}
      >
        <div className="wt-paper-tape" aria-hidden />
        <div className="wt-paper-kicker">AUTO-LINK</div>
        <div className="text-[13.5px] font-bold text-[#111111] mb-1">
          一键补齐关联
        </div>

        {phase === "config" && (
          <>
            <p className="wt-paper-hint" style={{ marginTop: 2 }}>
              读取角色人设、关联世界书与默认绑定用户的核心/长期记忆，自动找出缺失且有明确依据的关系连线；生成后先预览确认，绝不覆盖已有连线。
            </p>

            <label className="wt-paper-label">补齐范围</label>
            <div className="wt-autofill-scope-group">
              <button
                type="button"
                className={`wt-autofill-scope-card ${scope === "current_city" ? "is-active" : ""}`}
                onClick={() => setScope("current_city")}
              >
                <div className="wt-autofill-scope-title">仅当前城市</div>
                <div className="wt-autofill-scope-sub">
                  {currentWorldName} · {currentWorld.memberIds.length} 位角色
                </div>
              </button>

              <button
                type="button"
                disabled={!hasMultiCities}
                className={`wt-autofill-scope-card ${scope === "all_cities" && hasMultiCities ? "is-active" : ""}`}
                onClick={() => { if (hasMultiCities) setScope("all_cities"); }}
              >
                <div className="wt-autofill-scope-title">全部城市（含跨城）</div>
                <div className="wt-autofill-scope-sub">
                  {hasMultiCities
                    ? `共 ${allWorlds.length} 座城市 · ${totalCharacterCount} 位角色`
                    : "当前仅 1 座城市"}
                </div>
              </button>
            </div>

            <label className="wt-autofill-checkbox-row">
              <input
                type="checkbox"
                checked={includeUserRelations}
                onChange={e => setIncludeUserRelations(e.target.checked)}
              />
              <span>
                同时补齐「角色 ↔ 默认绑定用户身份」的关联
                <span className="block text-[10.5px] text-[#888888] font-normal mt-0.5">
                  遵循多用户隔离，仅读取各角色默认绑定用户的粗粒度事实与记忆
                </span>
              </span>
            </label>

            <div className="wt-paper-actions">
              <button type="button" className="wt-btn" onClick={handleClose}>
                取消
              </button>
              <span className="wt-paper-spacer" />
              <button
                type="button"
                className="wt-btn wt-btn-primary"
                onClick={handleStartAnalysis}
              >
                开始分析
              </button>
            </div>
          </>
        )}

        {phase === "loading" && (
          <div className="wt-autofill-state-box">
            <div className="wt-autofill-spinner" aria-hidden />
            <div className="text-[12.5px] font-semibold text-[#222222]">
              正在整理设定、世界书与长期记忆…
            </div>
            <p className="wt-paper-hint" style={{ marginTop: 4, textAlign: "center" }}>
              单次推理补齐缺失连线，不会修改当前关系图，请稍候。
            </p>
            <div className="wt-paper-actions w-full justify-center" style={{ marginTop: 12 }}>
              <button type="button" className="wt-btn" onClick={handleCancelLoading}>
                取消分析
              </button>
            </div>
          </div>
        )}

        {phase === "error" && (
          <div className="wt-autofill-state-box">
            <div className="text-[12.5px] font-bold text-[#c62828]">
              分析未能完成
            </div>
            <p className="wt-paper-hint" style={{ marginTop: 6, color: "#555555", textAlign: "center" }}>
              {errorMessage}
            </p>
            <p className="wt-paper-hint" style={{ marginTop: 4, textAlign: "center" }}>
              当前关系图数据未被修改。
            </p>
            <div className="wt-paper-actions w-full">
              <button type="button" className="wt-btn" onClick={() => setPhase("config")}>
                返回调整
              </button>
              <span className="wt-paper-spacer" />
              <button type="button" className="wt-btn wt-btn-primary" onClick={handleStartAnalysis}>
                重试
              </button>
            </div>
          </div>
        )}

        {phase === "preview" && (
          <>
            {result && (
              <div className="wt-autofill-stats">
                <span>角色 {result.stats.characterCount}</span>
                {result.stats.worldBookEntryCount > 0 && (
                  <span>世界书 {result.stats.worldBookEntryCount} 条</span>
                )}
                {result.stats.memoryEntryCount > 0 && (
                  <span>记忆 {result.stats.memoryEntryCount} 条</span>
                )}
                {result.filteredDuplicateCount > 0 && (
                  <span>已跳过已有 {result.filteredDuplicateCount} 条</span>
                )}
              </div>
            )}

            {items.length === 0 ? (
              <div className="wt-autofill-state-box" style={{ padding: "18px 8px 6px" }}>
                <div className="text-[12.5px] font-semibold text-[#222222]">
                  没有可补齐的新关联
                </div>
                <p className="wt-paper-hint" style={{ marginTop: 6, textAlign: "center" }}>
                  {result?.earlyStopReason
                    || (result && result.filteredDuplicateCount > 0
                      ? "分析出的关系均已存在于当前关系图中，无需重复补齐。"
                      : "根据当前人设、世界书与长期记忆，未发现有明确依据的新关联，现有连线保持不变。")}
                </p>
                <div className="wt-paper-actions w-full">
                  <button type="button" className="wt-btn" onClick={() => setPhase("config")}>
                    调整范围
                  </button>
                  <span className="wt-paper-spacer" />
                  <button type="button" className="wt-btn wt-btn-primary" onClick={handleClose}>
                    完成
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="wt-autofill-toolbar">
                  <span className="text-[11.5px] text-[#555555]">
                    共 <strong>{items.length}</strong> 条
                    （同城 {localCandidateCount} · 跨城 {crossCandidateCount}）
                    · 已选 <strong>{selectedItems.length}</strong>
                  </span>
                  <button
                    type="button"
                    className="wt-btn wt-btn-small"
                    onClick={handleToggleAll}
                  >
                    {allSelected ? "全不选" : "全选"}
                  </button>
                </div>

                <ul className="wt-autofill-list">
                  {items.map(item => {
                    const showCityNames = item.isCrossWorld || scope === "all_cities";
                    return (
                      <li
                        key={item.id}
                        className={`wt-autofill-card ${item.selected ? "" : "is-unselected"}`}
                      >
                        <div className="wt-autofill-card-head">
                          <input
                            type="checkbox"
                            className="wt-autofill-check"
                            checked={item.selected}
                            onChange={() => handleToggleItem(item.id)}
                            aria-label={`勾选 ${item.fromName} 与 ${item.toName} 的关联`}
                          />
                          <div className="wt-autofill-pair">
                            <span className="wt-autofill-node">
                              <strong>{item.fromName}</strong>
                              {item.fromIsUser && <span className="wt-autofill-user-tag">用户</span>}
                              {!item.fromIsUser && showCityNames && item.fromWorldName && (
                                <span className="wt-autofill-city-tag">{item.fromWorldName}</span>
                              )}
                            </span>
                            <span className="wt-relation-dash">是</span>
                            <span className="wt-autofill-node">
                              <strong>{item.toName}</strong>
                              {item.toIsUser && <span className="wt-autofill-user-tag">用户</span>}
                              {!item.toIsUser && showCityNames && item.toWorldName && (
                                <span className="wt-autofill-city-tag">{item.toWorldName}</span>
                              )}
                            </span>
                            <span className="wt-relation-dash">的</span>
                          </div>
                          <span className={`wt-autofill-badge ${item.isCrossWorld ? "is-cross" : "is-local"}`}>
                            {item.isCrossWorld ? "跨城" : "同城"}
                          </span>
                        </div>

                        <div className="wt-autofill-label-row">
                          <input
                            className="wt-paper-input wt-autofill-label-input"
                            value={item.label}
                            maxLength={16}
                            disabled={!item.selected}
                            onChange={e => handleLabelChange(item.id, e.target.value)}
                            placeholder="关系标签（如：同事 / 旧友）"
                          />
                        </div>

                        <div className="wt-autofill-evidence">
                          <span className="wt-autofill-source">{item.source}</span>
                          <span>{item.evidence}</span>
                        </div>
                      </li>
                    );
                  })}
                </ul>

                {hasEmptySelectedLabel && (
                  <p className="wt-paper-hint" style={{ color: "#c62828", marginTop: 6 }}>
                    有已勾选的关系标签为空，请补充后再确认写入。
                  </p>
                )}

                <div className="wt-paper-actions">
                  <button type="button" className="wt-btn" onClick={() => setPhase("config")}>
                    重选
                  </button>
                  <button type="button" className="wt-btn" onClick={handleClose}>
                    取消
                  </button>
                  <span className="wt-paper-spacer" />
                  <button
                    type="button"
                    className="wt-btn wt-btn-primary"
                    disabled={selectedItems.length === 0 || hasEmptySelectedLabel}
                    onClick={handleConfirmWrite}
                  >
                    确认写入（{selectedItems.length}）
                  </button>
                </div>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
