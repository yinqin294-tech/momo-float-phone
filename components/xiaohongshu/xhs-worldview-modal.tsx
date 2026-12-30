"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Globe2, Loader2, Save, Sparkles, Trash2 } from "lucide-react";
import {
  markXhsBgTaskConsumed,
  startXhsWorldviewGenTask,
  useXhsBgTask,
  xhsBgWorldviewGenKey,
} from "@/lib/xiaohongshu-bg-tasks";
import { saveCustomWorldviewPreset, updateXhsWorldviewConfig } from "@/lib/xiaohongshu-v2-storage";
import type { XhsCustomWorldview, XhsWorldviewConfig } from "@/lib/xiaohongshu-v2-types";

type XhsWorldviewModalProps = {
  ownerUserId: string;
  worldview: XhsWorldviewConfig;
  onChange: (next: XhsWorldviewConfig) => void;
  onClose: () => void;
  onNotice?: (message: string) => void;
};

export function XhsWorldviewModal({
  ownerUserId,
  worldview,
  onChange,
  onClose,
  onNotice,
}: XhsWorldviewModalProps) {
  const [mode, setMode] = useState<"default" | "custom">(worldview.mode);
  const [draft, setDraft] = useState<XhsCustomWorldview>({ ...worldview.customWorld });
  const [keywordsText, setKeywordsText] = useState(worldview.customWorld.keywords.join(" "));
  const [seedIdea, setSeedIdea] = useState("");
  const [genError, setGenError] = useState("");
  const mountedRef = useRef(true);
  const taskKey = xhsBgWorldviewGenKey(ownerUserId);
  const worldviewTask = useXhsBgTask<XhsCustomWorldview>(taskKey);
  const generating = worldviewTask?.status === "running";

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 后台生成完毕后（含关闭弹窗后再次重开），自动回填未消费的世界观草稿
  useEffect(() => {
    if (worldviewTask?.status === "success" && worldviewTask.result && !worldviewTask.consumed) {
      const generated = worldviewTask.result;
      setDraft(generated);
      setKeywordsText(generated.keywords.join(" "));
      setMode("custom");
      setGenError("");
      markXhsBgTaskConsumed(taskKey);
      onNotice?.(`已载入后台生成的世界观「${generated.name}」，可微调后应用`);
    } else if (worldviewTask?.status === "error" && worldviewTask.errorMessage && !worldviewTask.consumed) {
      setGenError(worldviewTask.errorMessage);
      markXhsBgTaskConsumed(taskKey);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [worldviewTask?.status, worldviewTask?.finishedAt, worldviewTask?.consumed, taskKey]);

  function parseKeywords(raw: string): string[] {
    return Array.from(
      new Set(
        raw
          .split(/[,，、\s#]+/)
          .map(s => s.trim())
          .filter(Boolean),
      ),
    ).slice(0, 12);
  }

  async function handleGenerateWithAI() {
    if (generating) return;
    const keywords = parseKeywords(keywordsText);
    if (keywords.length === 0 && !seedIdea.trim()) {
      setGenError("请先输入至少 1 个关键词或补充背景想法");
      return;
    }
    setGenError("");
    try {
      await startXhsWorldviewGenTask({
        ownerUserId,
        keywords,
        seedDescription: seedIdea.trim(),
      });
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : "AI 生成世界观失败";
      setGenError(msg);
      onNotice?.(msg);
    }
  }

  function handleApply() {
    const keywords = parseKeywords(keywordsText);
    const finalizedCustom: XhsCustomWorldview = {
      ...draft,
      name: draft.name.trim() || "专属世界观",
      keywords,
      updatedAt: new Date().toISOString(),
    };
    const next = updateXhsWorldviewConfig(ownerUserId, (prev) => ({
      ...prev,
      mode,
      customWorld: finalizedCustom,
    }));
    onChange(next);
    onNotice?.(mode === "default" ? "已切换为默认现实互联网生态" : `已启用世界观「${finalizedCustom.name}」`);
    onClose();
  }

  function handleSavePreset() {
    const keywords = parseKeywords(keywordsText);
    const finalizedCustom: XhsCustomWorldview = {
      ...draft,
      name: draft.name.trim() || "专属世界观",
      keywords,
      updatedAt: new Date().toISOString(),
    };
    const next = saveCustomWorldviewPreset(ownerUserId, finalizedCustom, { activate: true });
    setMode("custom");
    onChange(next);
    onNotice?.(`已保存并启用世界观方案「${finalizedCustom.name}」`);
  }

  function handleSelectSaved(savedId: string) {
    const found = worldview.savedWorlds.find(item => item.id === savedId);
    if (!found) return;
    setDraft({ ...found.customWorld });
    setKeywordsText(found.customWorld.keywords.join(" "));
    setMode("custom");
    const next = updateXhsWorldviewConfig(ownerUserId, (prev) => ({
      ...prev,
      mode: "custom",
      activeSavedId: savedId,
      customWorld: { ...found.customWorld },
    }));
    onChange(next);
    onNotice?.(`已切换至「${found.name}」`);
  }

  function handleDeleteSaved(savedId: string) {
    const next = updateXhsWorldviewConfig(ownerUserId, (prev) => ({
      ...prev,
      activeSavedId: prev.activeSavedId === savedId ? undefined : prev.activeSavedId,
      savedWorlds: prev.savedWorlds.filter(item => item.id !== savedId),
    }));
    onChange(next);
  }

  return (
    <div className="xhs-modal-backdrop" onClick={onClose}>
      <section
        className="xhs-profile-edit-sheet xhs-v2-sheet"
        onClick={event => event.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="小红书世界观配置"
      >
        <header className="xhs-profile-edit-header">
          <strong>小红书世界观</strong>
          <button type="button" className="xhs-sheet-close-btn" onClick={onClose} aria-label="关闭">×</button>
        </header>

        <div className="xhs-profile-edit-body">
          <div className="xhs-v2-segment">
            <button
              type="button"
              className={mode === "default" ? "is-active" : ""}
              onClick={() => setMode("default")}
            >
              <Globe2 size={14} />
              默认现实生态
            </button>
            <button
              type="button"
              className={mode === "custom" ? "is-active" : ""}
              onClick={() => setMode("custom")}
            >
              <Sparkles size={14} />
              自定义 / AI 世界观
            </button>
          </div>

          {mode === "default" ? (
            <div className="xhs-v2-info-card">
              <strong>默认生态模式</strong>
              <p>
                直接承接当前真实互联网小红书氛围 + 现有角色 APP 与世界书设定。首页信息流、路人 NPC、角色账号生成与热搜都会按现实互联网逻辑自然运行。
              </p>
            </div>
          ) : (
            <>
              <div className="xhs-v2-ai-box">
                <span className="xhs-profile-edit-section-title">AI GENERATOR <em>关键词一键生成</em></span>
                <input
                  className="xhs-profile-edit-pill"
                  value={keywordsText}
                  onChange={e => setKeywordsText(e.target.value)}
                  placeholder="输入关键词，如：娱乐圈 顶流 选秀 狗仔 饭圈"
                />
                <input
                  className="xhs-profile-edit-pill"
                  value={seedIdea}
                  onChange={e => setSeedIdea(e.target.value)}
                  placeholder="可选补充想法（如：架空港风都市 / 贵族高校 / 赛博不夜城）"
                />
                {genError ? <div className="xhs-onboarding-error">{genError}</div> : null}
                <button
                  type="button"
                  className="xhs-v2-ai-btn"
                  onClick={() => void handleGenerateWithAI()}
                  disabled={generating}
                >
                  {generating ? <Loader2 size={15} className="cp-spin" /> : <Sparkles size={15} />}
                  {generating ? "正在构筑世界观生态..." : "AI 一键生成专属世界观"}
                </button>
              </div>

              <div className="xhs-profile-edit-field">
                <span className="xhs-profile-edit-section-title">WORLD NAME <em>世界观名称</em></span>
                <input
                  className="xhs-profile-edit-pill"
                  value={draft.name}
                  onChange={e => setDraft(prev => ({ ...prev, name: e.target.value }))}
                  placeholder="如：霓虹演艺圈 / 圣樱高校"
                />
              </div>

              <div className="xhs-profile-edit-field">
                <span className="xhs-profile-edit-section-title">SETTING <em>时代背景与城市格局</em></span>
                <textarea
                  className="xhs-profile-edit-pill xhs-v2-textarea"
                  value={draft.eraAndSetting}
                  onChange={e => setDraft(prev => ({ ...prev, eraAndSetting: e.target.value }))}
                  placeholder="描述这个世界的城市、阶层与时代基调..."
                />
              </div>

              <div className="xhs-profile-edit-field">
                <span className="xhs-profile-edit-section-title">CULTURE <em>平台文化与热梗风向</em></span>
                <textarea
                  className="xhs-profile-edit-pill xhs-v2-textarea"
                  value={draft.platformCulture}
                  onChange={e => setDraft(prev => ({ ...prev, platformCulture: e.target.value }))}
                  placeholder="这个世界的小红书流行聊什么、有什么黑话和热门分区..."
                />
              </div>

              <div className="xhs-profile-edit-field">
                <span className="xhs-profile-edit-section-title">NPC ARCHETYPES <em>路人与大V画像</em></span>
                <textarea
                  className="xhs-profile-edit-pill xhs-v2-textarea"
                  value={draft.npcArchetypes}
                  onChange={e => setDraft(prev => ({ ...prev, npcArchetypes: e.target.value }))}
                  placeholder="常见的路人网友、圈内博主、瓜主或黑粉身份..."
                />
              </div>

              <div className="xhs-profile-edit-field">
                <span className="xhs-profile-edit-section-title">RULES <em>设定规则与边界（可选）</em></span>
                <input
                  className="xhs-profile-edit-pill"
                  value={draft.tabooOrRules || ""}
                  onChange={e => setDraft(prev => ({ ...prev, tabooOrRules: e.target.value }))}
                  placeholder="例如：不可出现违背时代设定的事物"
                />
              </div>

              <button type="button" className="xhs-v2-ghost-btn" onClick={handleSavePreset}>
                <Save size={14} />
                保存为可切换方案
              </button>
            </>
          )}

          {worldview.savedWorlds.length > 0 ? (
            <div className="xhs-profile-edit-field">
              <span className="xhs-profile-edit-section-title">SAVED <em>已保存的世界观方案</em></span>
              <div className="xhs-v2-saved-list">
                {worldview.savedWorlds.map((item) => {
                  const active = mode === "custom" && worldview.activeSavedId === item.id;
                  return (
                    <div key={item.id} className={`xhs-v2-saved-item ${active ? "is-active" : ""}`}>
                      <button
                        type="button"
                        className="xhs-v2-saved-pick"
                        onClick={() => handleSelectSaved(item.id)}
                      >
                        <div>
                          <strong>{item.name}</strong>
                          <span>{item.customWorld.eraAndSetting.slice(0, 42)}</span>
                        </div>
                        {active ? <Check size={15} /> : null}
                      </button>
                      <button
                        type="button"
                        className="xhs-v2-saved-del"
                        onClick={() => handleDeleteSaved(item.id)}
                        aria-label="删除方案"
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>

        <footer className="xhs-profile-edit-footer">
          <button type="button" className="xhs-profile-edit-footer-cancel" onClick={onClose}>
            取消
          </button>
          <button type="button" className="xhs-profile-edit-footer-save" onClick={handleApply}>
            应用世界观
          </button>
        </footer>
      </section>
    </div>
  );
}
