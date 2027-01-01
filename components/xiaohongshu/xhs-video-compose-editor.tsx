"use client";

import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import {
  ArrowDown,
  ArrowUp,
  Camera,
  Film,
  ImagePlus,
  Loader2,
  Minus,
  Music2,
  Play,
  Plus,
  Sparkles,
  Trash2,
  Wand2,
} from "lucide-react";
import { saveChatImageToIndexedDB } from "@/lib/chat-asset-storage";
import { generateImageFromConfiguredApi, resolveConfiguredImageGenerationSettings } from "@/lib/image-generation-service";
import { compressAndSaveXhsImage } from "@/lib/xiaohongshu-media";
import {
  markXhsBgTaskConsumed,
  startXhsVideoScriptGenTask,
  useXhsBgTask,
  xhsBgVideoScriptGenKey,
} from "@/lib/xiaohongshu-bg-tasks";
import type { XhsGeneratedUserVideoDraft } from "@/lib/xiaohongshu-v2-engine";
import type { XhsNoteV2, XhsTextVideoScene, XhsTextVideoScript } from "@/lib/xiaohongshu-v2-types";
import { XhsTextVideoPlayer } from "./xhs-text-video-player";

export type XhsVideoComposeDraft = {
  bgmTitle: string;
  aspectMood: "warm_film" | "cool_night" | "vibrant_vlog" | "minimal_mono";
  videoDescription: string;
  coverAssetId?: string;
  coverPreviewUrl?: string;
  scenes: XhsTextVideoScene[];
};

export function createInitialVideoComposeDraft(): XhsVideoComposeDraft {
  return {
    bgmTitle: "原声 · 日常微风",
    aspectMood: "warm_film",
    videoDescription: "",
    scenes: [
      {
        id: `vsc_${Date.now()}_1`,
        atSec: 0,
        durationSec: 4,
        visualDesc: "",
        cameraAction: "开场缓推",
        subtitle: "",
        audioAmbience: "自然环境音",
      },
    ],
  };
}

const MIN_SCENE_DURATION_SEC = 1;
const MAX_SCENE_DURATION_SEC = 60;
const DEFAULT_SCENE_DURATION_SEC = 4;

function clampSceneDurationSec(raw: unknown, fallback = DEFAULT_SCENE_DURATION_SEC): number {
  const parsed = typeof raw === "string" ? Number(raw.trim()) : Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.max(MIN_SCENE_DURATION_SEC, Math.min(MAX_SCENE_DURATION_SEC, Math.round(parsed)));
}

export function buildFinalizedVideoScript(draft: XhsVideoComposeDraft, fallbackAuthor: string): XhsTextVideoScript {
  let cursor = 0;
  const scenes: XhsTextVideoScene[] = draft.scenes
    .filter(s => s.visualDesc.trim() || s.subtitle.trim())
    .map((s, idx) => {
      const dur = clampSceneDurationSec(s.durationSec, DEFAULT_SCENE_DURATION_SEC);
      const atSec = Number(cursor.toFixed(1));
      cursor += dur;
      return {
        id: s.id || `vsc_${idx + 1}`,
        atSec,
        durationSec: dur,
        visualDesc: s.visualDesc.trim() || s.subtitle.trim() || "随手记录的一帧画面",
        ...(s.cameraAction?.trim() ? { cameraAction: s.cameraAction.trim() } : {}),
        subtitle: s.subtitle.trim() || s.visualDesc.trim().slice(0, 60) || "",
        ...(s.audioAmbience?.trim() ? { audioAmbience: s.audioAmbience.trim() } : {}),
        ...(s.stickerNote?.trim() ? { stickerNote: s.stickerNote.trim() } : {}),
      };
    });

  if (scenes.length === 0) {
    scenes.push({
      id: "vsc_fallback_1",
      atSec: 0,
      durationSec: DEFAULT_SCENE_DURATION_SEC,
      visualDesc: draft.videoDescription.trim() || "镜头缓缓扫过眼前一幕",
      subtitle: draft.videoDescription.trim().slice(0, 60) || "记录此刻",
    });
    cursor = DEFAULT_SCENE_DURATION_SEC;
  }

  return {
    durationSec: Math.max(MIN_SCENE_DURATION_SEC, Math.round(cursor)),
    bgmTitle: draft.bgmTitle.trim() || `原声 - ${fallbackAuthor}`,
    aspectMood: draft.aspectMood || "warm_film",
    scenes,
  };
}

const MOOD_OPTIONS: Array<{ id: XhsVideoComposeDraft["aspectMood"]; label: string }> = [
  { id: "warm_film", label: "暖调胶片" },
  { id: "cool_night", label: "夜色清冷" },
  { id: "vibrant_vlog", label: "鲜活 Vlog" },
  { id: "minimal_mono", label: "极简留白" },
];

type XhsVideoComposeEditorProps = {
  ownerUserId: string;
  activeUserAccountId: string | null;
  authorName: string;
  authorAvatar: string;
  title: string;
  body: string;
  tags: string[];
  value: XhsVideoComposeDraft;
  onChange: (next: XhsVideoComposeDraft) => void;
  onApplyAiMetadata: (meta: { title?: string; body?: string; tags?: string[] }) => void;
  onCoverAssetCreated: (assetId: string, previewUrl: string) => void;
  onNotice?: (message: string) => void;
};

export function XhsVideoComposeEditor({
  ownerUserId,
  activeUserAccountId,
  authorName,
  authorAvatar,
  title,
  body,
  tags,
  value,
  onChange,
  onApplyAiMetadata,
  onCoverAssetCreated,
  onNotice,
}: XhsVideoComposeEditorProps) {
  const [aiIdea, setAiIdea] = useState("");
  const [aiSceneCount, setAiSceneCount] = useState(5);
  const [aiError, setAiError] = useState("");
  const [coverGenerating, setCoverGenerating] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [durationDrafts, setDurationDrafts] = useState<Record<string, string>>({});
  const coverFileRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);

  const taskKey = xhsBgVideoScriptGenKey(ownerUserId);
  const scriptTask = useXhsBgTask<XhsGeneratedUserVideoDraft>(taskKey);
  const generatingScript = scriptTask?.status === "running";

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 后台分镜生成完毕后（含关闭发布弹窗后再次打开），自动回填到逐帧编辑器
  useEffect(() => {
    if (scriptTask?.status === "success" && scriptTask.result && !scriptTask.consumed) {
      const res = scriptTask.result;
      onChange({
        ...value,
        bgmTitle: res.bgmTitle,
        aspectMood: res.aspectMood,
        videoDescription: res.videoDescription,
        scenes: res.scenes,
      });
      setDurationDrafts({});
      onApplyAiMetadata({
        title: res.title,
        body: res.body,
        tags: res.tags,
      });
      setAiError("");
      markXhsBgTaskConsumed(taskKey);
      onNotice?.(`已回填 AI 生成的 ${res.scenes.length} 帧视频分镜，可继续微调或预览`);
    } else if (scriptTask?.status === "error" && scriptTask.errorMessage && !scriptTask.consumed) {
      setAiError(scriptTask.errorMessage);
      markXhsBgTaskConsumed(taskKey);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scriptTask?.status, scriptTask?.finishedAt, scriptTask?.consumed, taskKey]);

  const totalDurationSec = useMemo(
    () =>
      value.scenes.reduce((sum, s) => {
        const draftVal = durationDrafts[s.id];
        if (draftVal !== undefined && draftVal.trim() !== "") {
          const parsed = Number(draftVal.trim());
          if (Number.isFinite(parsed) && parsed > 0) {
            return sum + Math.max(MIN_SCENE_DURATION_SEC, Math.min(MAX_SCENE_DURATION_SEC, Math.round(parsed)));
          }
        }
        return sum + clampSceneDurationSec(s.durationSec, DEFAULT_SCENE_DURATION_SEC);
      }, 0),
    [value.scenes, durationDrafts],
  );

  function updateScene(idx: number, patch: Partial<XhsTextVideoScene>) {
    const nextScenes = value.scenes.map((s, i) => (i === idx ? { ...s, ...patch } : s));
    onChange({ ...value, scenes: nextScenes });
  }

  function handleDurationDraftChange(idx: number, sceneId: string, raw: string) {
    const digitsOnly = raw.replace(/[^\d]/g, "").slice(0, 3);
    setDurationDrafts(prev => ({ ...prev, [sceneId]: digitsOnly }));
    if (digitsOnly !== "") {
      const parsed = Number(digitsOnly);
      if (Number.isFinite(parsed) && parsed >= MIN_SCENE_DURATION_SEC && parsed <= MAX_SCENE_DURATION_SEC) {
        updateScene(idx, { durationSec: Math.round(parsed) });
      }
    }
  }

  function handleDurationDraftBlur(idx: number, scene: XhsTextVideoScene) {
    const draftVal = durationDrafts[scene.id];
    const resolved = clampSceneDurationSec(
      draftVal !== undefined ? draftVal : scene.durationSec,
      DEFAULT_SCENE_DURATION_SEC,
    );
    updateScene(idx, { durationSec: resolved });
    setDurationDrafts((prev) => {
      if (!(scene.id in prev)) return prev;
      const copy = { ...prev };
      delete copy[scene.id];
      return copy;
    });
  }

  function adjustSceneDuration(idx: number, scene: XhsTextVideoScene, delta: number) {
    const currentBase = clampSceneDurationSec(
      durationDrafts[scene.id] !== undefined && durationDrafts[scene.id] !== ""
        ? durationDrafts[scene.id]
        : scene.durationSec,
      DEFAULT_SCENE_DURATION_SEC,
    );
    const nextVal = Math.max(MIN_SCENE_DURATION_SEC, Math.min(MAX_SCENE_DURATION_SEC, currentBase + delta));
    updateScene(idx, { durationSec: nextVal });
    setDurationDrafts((prev) => {
      if (!(scene.id in prev)) return prev;
      const copy = { ...prev };
      delete copy[scene.id];
      return copy;
    });
  }

  function addScene() {
    if (value.scenes.length >= 12) {
      onNotice?.("单条视频笔记最多支持 12 个分镜");
      return;
    }
    const next: XhsTextVideoScene = {
      id: `vsc_${Date.now()}_${value.scenes.length + 1}`,
      atSec: totalDurationSec,
      durationSec: DEFAULT_SCENE_DURATION_SEC,
      visualDesc: "",
      cameraAction: "",
      subtitle: "",
      audioAmbience: "",
    };
    onChange({ ...value, scenes: [...value.scenes, next] });
  }

  function removeScene(idx: number) {
    if (value.scenes.length <= 1) {
      onNotice?.("至少保留 1 个分镜");
      return;
    }
    const targetId = value.scenes[idx]?.id;
    if (targetId) {
      setDurationDrafts((prev) => {
        if (!(targetId in prev)) return prev;
        const copy = { ...prev };
        delete copy[targetId];
        return copy;
      });
    }
    onChange({ ...value, scenes: value.scenes.filter((_, i) => i !== idx) });
  }

  function moveScene(idx: number, dir: -1 | 1) {
    const target = idx + dir;
    if (target < 0 || target >= value.scenes.length) return;
    const copy = [...value.scenes];
    const [picked] = copy.splice(idx, 1);
    copy.splice(target, 0, picked);
    onChange({ ...value, scenes: copy });
  }

  async function handleGenerateScript() {
    if (generatingScript) return;
    const seed = aiIdea.trim() || title.trim() || body.trim();
    if (!seed) {
      setAiError("请先填写一段视频梗概或想法");
      return;
    }
    setAiError("");
    try {
      await startXhsVideoScriptGenTask({
        ownerUserId,
        activeUserAccountId,
        idea: seed,
        aspectMood: value.aspectMood,
        sceneCount: aiSceneCount,
      });
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : "AI 生成分镜失败";
      setAiError(msg);
      onNotice?.(msg);
    }
  }

  async function handleCoverUpload(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const res = await compressAndSaveXhsImage(file, { maxWidth: 900, maxHeight: 1400, quality: 0.85 });
      onCoverAssetCreated(res.assetId, res.previewUrl);
      onChange({ ...value, coverAssetId: res.assetId, coverPreviewUrl: res.previewUrl });
      onNotice?.("已上传视频封面");
    } catch (err) {
      onNotice?.(err instanceof Error ? err.message : "封面上传失败");
    }
  }

  async function handleGenerateCoverWithAI() {
    if (coverGenerating) return;
    const imgSettings = resolveConfiguredImageGenerationSettings(undefined, "xiaohongshu");
    if (!imgSettings.enabled) {
      onNotice?.("尚未开启生图 API，请先在「设置 → 生图设置」启用或直接相册上传封面");
      return;
    }
    const promptDesc = [
      value.videoDescription.trim(),
      value.scenes[0]?.visualDesc.trim(),
      title.trim(),
      aiIdea.trim(),
    ].filter(Boolean).join("，");
    if (!promptDesc) {
      onNotice?.("请先填写标题、梗概或第一帧画面描写再生成封面");
      return;
    }
    setCoverGenerating(true);
    try {
      const generated = await generateImageFromConfiguredApi({
        description: `小红书竖屏短视频封面，无文字水印：${promptDesc.slice(0, 260)}`,
        appId: "xiaohongshu",
        portraitOutput: true,
        persistResult: false,
      });
      if (!mountedRef.current) return;
      if (!generated) {
        onNotice?.("生图 API 未配置完整，已静默跳过，你也可以直接从相册上传封面");
        return;
      }
      const assetId = await saveChatImageToIndexedDB(generated.blob);
      const previewUrl = URL.createObjectURL(generated.blob);
      onCoverAssetCreated(assetId, previewUrl);
      onChange({ ...value, coverAssetId: assetId, coverPreviewUrl: previewUrl });
      onNotice?.("AI 视频封面已生成");
    } catch (err) {
      if (!mountedRef.current) return;
      onNotice?.(err instanceof Error ? `封面生图未完成：${err.message}` : "封面生图失败，可改用相册上传");
    } finally {
      if (mountedRef.current) setCoverGenerating(false);
    }
  }

  const previewNote = useMemo<XhsNoteV2>(() => {
    const script = buildFinalizedVideoScript(value, authorName);
    const now = new Date().toISOString();
    return {
      id: "xhs_video_preview_draft",
      type: "video",
      source: "user",
      authorId: activeUserAccountId || "user",
      authorAccountId: activeUserAccountId || undefined,
      authorName,
      title: title.trim() || "视频预览",
      body: body.trim() || value.videoDescription.trim() || "预览模式",
      videoDescription: value.videoDescription.trim() || script.scenes[0]?.visualDesc,
      videoScript: script,
      coverIcon: "▶",
      tone: "graphite",
      tags,
      likeCount: 0,
      saveCount: 0,
      commentCount: 0,
      liked: false,
      saved: false,
      recentLikeNames: [],
      recentSaveNames: [],
      comments: [],
      imageAssetId: value.coverAssetId,
      createdAt: now,
      updatedAt: now,
    };
  }, [value, authorName, activeUserAccountId, title, body, tags]);

  return (
    <div className="xhs-video-editor">
      {/* AI 一键生成分镜区 */}
      <div className="xhs-video-ai-card">
        <div className="xhs-video-ai-head">
          <Sparkles size={14} />
          <strong>AI 一键生成分镜</strong>
          <span>后台运行 · 关窗不丢草稿</span>
        </div>
        <textarea
          className="xhs-video-ai-input"
          rows={2}
          value={aiIdea}
          onChange={e => setAiIdea(e.target.value)}
          placeholder="写一句想拍的梗概，例如：雨夜在便利店偶遇旧友，一起分一杯热关东煮..."
        />
        <div className="xhs-video-ai-controls">
          <label className="xhs-video-count-pick">
            <span>目标帧数</span>
            <select
              value={aiSceneCount}
              onChange={e => setAiSceneCount(Number(e.target.value))}
            >
              {[3, 4, 5, 6, 7, 8].map(n => (
                <option key={n} value={n}>{n} 帧</option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="xhs-v2-primary-btn xhs-video-ai-btn"
            onClick={() => void handleGenerateScript()}
            disabled={generatingScript}
          >
            {generatingScript ? <Loader2 size={13} className="cp-spin" /> : <Wand2 size={13} />}
            {generatingScript ? "后台生成分镜中..." : "AI 生成分镜"}
          </button>
        </div>
        {aiError ? <div className="xhs-video-ai-error">{aiError}</div> : null}
      </div>

      {/* 封面上传 / AI 出封面 + 整体氛围与 BGM */}
      <div className="xhs-video-meta-card">
        <div className="xhs-video-cover-row">
          <div className="xhs-video-cover-thumb">
            {value.coverPreviewUrl ? (
              <img src={value.coverPreviewUrl} alt="视频封面" />
            ) : (
              <Film size={22} />
            )}
          </div>
          <div className="xhs-video-cover-ops">
            <strong>视频封面（可选）</strong>
            <div className="xhs-video-cover-btns">
              <button
                type="button"
                className="xhs-video-cover-btn"
                onClick={() => coverFileRef.current?.click()}
              >
                <ImagePlus size={13} />
                相册上传
              </button>
              <button
                type="button"
                className="xhs-video-cover-btn is-accent"
                onClick={() => void handleGenerateCoverWithAI()}
                disabled={coverGenerating}
              >
                {coverGenerating ? <Loader2 size={13} className="cp-spin" /> : <Sparkles size={13} />}
                {coverGenerating ? "生图中..." : "AI 生成封面"}
              </button>
              {value.coverAssetId ? (
                <button
                  type="button"
                  className="xhs-video-cover-btn"
                  onClick={() => onChange({ ...value, coverAssetId: undefined, coverPreviewUrl: undefined })}
                >
                  清除
                </button>
              ) : null}
            </div>
            <input
              ref={coverFileRef}
              type="file"
              accept="image/*"
              hidden
              onChange={e => void handleCoverUpload(e)}
            />
          </div>
        </div>

        <div className="xhs-video-bgm-field">
          <label>整体 BGM / 配乐</label>
          <input
            className="xhs-profile-edit-pill"
            value={value.bgmTitle}
            onChange={e => onChange({ ...value, bgmTitle: e.target.value })}
            placeholder="如：原声 · 雨夜爵士钢琴"
            maxLength={64}
          />
        </div>

        <div className="xhs-video-mood-row">
          {MOOD_OPTIONS.map(opt => (
            <button
              key={opt.id}
              type="button"
              className={`xhs-video-mood-chip ${value.aspectMood === opt.id ? "is-active" : ""}`}
              onClick={() => onChange({ ...value, aspectMood: opt.id })}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* 逐帧手写分镜列表 */}
      <div className="xhs-video-scenes-head">
        <div className="xhs-video-scenes-title">
          <span className="xhs-video-scenes-title-main">
            <Film size={14} />
            <strong>分镜脚本</strong>
          </span>
          <span className="xhs-video-scenes-badge">
            {value.scenes.length} 帧 · 共 {totalDurationSec}s
          </span>
        </div>
        <div className="xhs-video-scenes-head-ops">
          <button
            type="button"
            className="xhs-video-tool-btn"
            onClick={() => setPreviewOpen(true)}
          >
            <Play size={12} />
            <span>即时预览</span>
          </button>
          <button
            type="button"
            className="xhs-video-tool-btn is-accent"
            onClick={addScene}
          >
            <Plus size={13} />
            <span>新增一帧</span>
          </button>
        </div>
      </div>

      <div className="xhs-video-scenes-list">
        {value.scenes.map((scene, idx) => {
          const durationInputValue =
            durationDrafts[scene.id] !== undefined
              ? durationDrafts[scene.id]
              : String(scene.durationSec ?? DEFAULT_SCENE_DURATION_SEC);
          const currentSecForBtn = clampSceneDurationSec(
            durationInputValue !== "" ? durationInputValue : scene.durationSec,
            DEFAULT_SCENE_DURATION_SEC,
          );
          return (
            <div key={scene.id} className="xhs-video-scene-card">
              <div className="xhs-video-scene-card-head">
                <div className="xhs-video-scene-head-left">
                  <span className="xhs-video-scene-pill">
                    镜头 {String(idx + 1).padStart(2, "0")}
                  </span>
                  <div className="xhs-video-sec-stepper" aria-label={`镜头 ${idx + 1} 时长`}>
                    <button
                      type="button"
                      className="xhs-video-sec-step-btn"
                      onClick={() => adjustSceneDuration(idx, scene, -1)}
                      disabled={currentSecForBtn <= MIN_SCENE_DURATION_SEC}
                      aria-label="减少 1 秒"
                    >
                      <Minus size={11} />
                    </button>
                    <label className="xhs-video-sec-input">
                      <input
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        autoComplete="off"
                        aria-label={`镜头 ${idx + 1} 秒数`}
                        value={durationInputValue}
                        placeholder="4"
                        onChange={e => handleDurationDraftChange(idx, scene.id, e.target.value)}
                        onBlur={() => handleDurationDraftBlur(idx, scene)}
                      />
                      <span>秒</span>
                    </label>
                    <button
                      type="button"
                      className="xhs-video-sec-step-btn"
                      onClick={() => adjustSceneDuration(idx, scene, 1)}
                      disabled={currentSecForBtn >= MAX_SCENE_DURATION_SEC}
                      aria-label="增加 1 秒"
                    >
                      <Plus size={11} />
                    </button>
                  </div>
                </div>
                <div className="xhs-video-scene-card-ops">
                  <button
                    type="button"
                    onClick={() => moveScene(idx, -1)}
                    disabled={idx === 0}
                    aria-label="上移分镜"
                  >
                    <ArrowUp size={13} />
                  </button>
                  <button
                    type="button"
                    onClick={() => moveScene(idx, 1)}
                    disabled={idx === value.scenes.length - 1}
                    aria-label="下移分镜"
                  >
                    <ArrowDown size={13} />
                  </button>
                  <button
                    type="button"
                    className="is-danger"
                    onClick={() => removeScene(idx)}
                    aria-label="删除分镜"
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>

              <div className="xhs-video-scene-field">
                <span className="xhs-video-scene-field-label">画面描写</span>
                <textarea
                  className="xhs-video-scene-textarea"
                  rows={2}
                  value={scene.visualDesc}
                  onChange={e => updateScene(idx, { visualDesc: e.target.value })}
                  placeholder="这一帧镜头里发生了什么..."
                />
              </div>

              <div className="xhs-video-scene-field">
                <span className="xhs-video-scene-field-label">台词 / 旁白字幕</span>
                <input
                  className="xhs-video-scene-input"
                  value={scene.subtitle}
                  onChange={e => updateScene(idx, { subtitle: e.target.value })}
                  placeholder="屏幕下方出现的字幕或人物台词..."
                />
              </div>

              <div className="xhs-video-scene-subgrid">
                <div className="xhs-video-scene-mini-field">
                  <Camera size={12} />
                  <input
                    value={scene.cameraAction || ""}
                    onChange={e => updateScene(idx, { cameraAction: e.target.value })}
                    placeholder="运镜/动作（如特写缓推）"
                  />
                </div>
                <div className="xhs-video-scene-mini-field">
                  <Music2 size={12} />
                  <input
                    value={scene.audioAmbience || ""}
                    onChange={e => updateScene(idx, { audioAmbience: e.target.value })}
                    placeholder="音效/氛围（如雨声渐起）"
                  />
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* 即时预览播放器覆盖层 */}
      {previewOpen ? (
        <div className="xhs-video-preview-overlay" role="dialog" aria-modal="true" aria-label="视频笔记预览">
          <XhsTextVideoPlayer
            note={previewNote}
            hasPrevious={false}
            hasNext={false}
            avatarSrc={authorAvatar}
            coverImageUrl={value.coverPreviewUrl}
            isFollowing={false}
            showFollowButton={false}
            collapseBilingualTranslation={false}
            commentsOpen={false}
            commentCount={0}
            commentBusy={false}
            canManage={false}
            commentsSlot={null}
            onSetCommentsOpen={() => {}}
            onBack={() => setPreviewOpen(false)}
            onSwitchVideo={() => {}}
            onToggleLike={() => {}}
            onToggleSave={() => {}}
            onToggleFollow={() => {}}
            onShare={() => {}}
            onDelete={() => {}}
            onOpenAuthor={() => {}}
            onClickTag={() => {}}
          />
        </div>
      ) : null}
    </div>
  );
}
