"use client";

import { useEffect, useMemo, useState, type CSSProperties } from "react";
import {
  Bell,
  ChevronRight,
  Clock,
  Compass,
  Eye,
  Heart,
  Link2,
  MessageSquare,
  MessageSquareDashed,
  Radio,
  RotateCcw,
  Send,
  Sparkles,
  ThumbsUp,
  Tv,
  Users,
  type LucideIcon,
} from "lucide-react";
import { PageShell } from "@/components/ui/page-shell";
import { Toggle } from "@/components/ui/form";
import type { Character } from "@/lib/character-types";
import { resolveChatCharacterAvatar } from "@/lib/chat-storage";
import { BINDING_ACCENTS, CONTENT_APP_ACCENTS } from "@/lib/ui-accent-colors";
import {
  XHS_IMMEDIATE_POST_DONE_EVENT,
  isXhsAutoTaskInFlight,
  triggerXhsImmediateCharacterPost,
} from "@/lib/xiaohongshu-auto-service";
import {
  loadXhsAutoActivityConfig,
  loadXhsWorldConfig,
  saveXhsAutoActivityConfig,
} from "@/lib/xiaohongshu-v2-storage";
import {
  DEFAULT_XHS_AUTO_ACTIVITY_CONFIG,
  type XhsAutoActivityConfig,
} from "@/lib/xiaohongshu-v2-types";

type XhsInteractionSettingsPageProps = {
  ownerUserId: string;
  worldviewId: string;
  characters: Character[];
  onBack: () => void;
  onNotice?: (message: string) => void;
};

const iconStyle = (color: string): CSSProperties => ({
  "--icon-color": color,
} as CSSProperties);

function SettingsIcon({ icon: Icon, color }: { icon: LucideIcon; color: string }) {
  return (
    <span className="chat-info-icon" style={iconStyle(color)}>
      <Icon size={20} strokeWidth={1.8} />
    </span>
  );
}

function SliderRow({
  icon,
  color,
  label,
  desc,
  value,
  valueLabel,
  min,
  max,
  step,
  onChange,
}: {
  icon: LucideIcon;
  color: string;
  label: string;
  desc?: string;
  value: number;
  valueLabel: string;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
}) {
  return (
    <div className="menu-item profile-slider-item">
      <div className="profile-slider-header">
        <SettingsIcon icon={icon} color={color} />
        <div className="menu-label-group">
          <span className="menu-label">{label}</span>
          {desc ? <span className="menu-desc">{desc}</span> : null}
        </div>
        <span className="profile-slider-current">{valueLabel}</span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={e => onChange(Number(e.target.value))}
        className="ui-slider profile-settings-slider"
      />
    </div>
  );
}

function formatDurationMinutes(minutes: number): string {
  if (minutes < 60) return `${minutes}分钟`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m > 0 ? `${h}小时${m}分` : `${h}小时`;
}

export function XhsInteractionSettingsPage({
  ownerUserId,
  worldviewId,
  characters,
  onBack,
  onNotice,
}: XhsInteractionSettingsPageProps) {
  const [config, setConfig] = useState<XhsAutoActivityConfig>(() => loadXhsAutoActivityConfig(worldviewId));
  const [showAutoPostList, setShowAutoPostList] = useState(false);
  const [showAutoBrowseList, setShowAutoBrowseList] = useState(false);
  const [showImmediatePicker, setShowImmediatePicker] = useState(false);
  const [selectedImmediateIds, setSelectedImmediateIds] = useState<Set<string>>(new Set());
  const [postingImmediate, setPostingImmediate] = useState<boolean>(() => isXhsAutoTaskInFlight());
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);

  const worldConfig = useMemo(() => loadXhsWorldConfig(worldviewId), [worldviewId, config]);
  const excludedSet = useMemo(() => new Set(worldConfig.excludedCharacterIds), [worldConfig.excludedCharacterIds]);
  const worldCharacters = useMemo(
    () => characters.filter(c => !excludedSet.has(c.id)),
    [characters, excludedSet],
  );
  const excludedCount = characters.length - worldCharacters.length;

  useEffect(() => {
    setConfig(loadXhsAutoActivityConfig(worldviewId));
  }, [worldviewId]);

  useEffect(() => {
    const onDone = () => {
      setPostingImmediate(false);
      onNotice?.("所选角色小红书发帖任务已完成");
    };
    window.addEventListener(XHS_IMMEDIATE_POST_DONE_EVENT, onDone);
    return () => window.removeEventListener(XHS_IMMEDIATE_POST_DONE_EVENT, onDone);
  }, [onNotice]);

  function update(patch: Partial<XhsAutoActivityConfig>) {
    const saved = saveXhsAutoActivityConfig(worldviewId, patch);
    setConfig(saved);
  }

  const autoPostSet = useMemo(() => new Set(config.autoPostCharacterIds), [config.autoPostCharacterIds]);
  const autoBrowseSet = useMemo(() => new Set(config.autoBrowseCharacterIds), [config.autoBrowseCharacterIds]);

  const activeAutoPostCount = worldCharacters.filter(c => autoPostSet.has(c.id)).length;
  const activeAutoBrowseCount = worldCharacters.filter(c => autoBrowseSet.has(c.id)).length;

  function toggleAutoPostChar(characterId: string, enabled: boolean) {
    const next = new Set(config.autoPostCharacterIds);
    if (enabled) next.add(characterId);
    else next.delete(characterId);
    update({ autoPostCharacterIds: Array.from(next) });
  }

  function toggleAutoBrowseChar(characterId: string, enabled: boolean) {
    const next = new Set(config.autoBrowseCharacterIds);
    if (enabled) next.add(characterId);
    else next.delete(characterId);
    update({ autoBrowseCharacterIds: Array.from(next) });
  }

  function toggleImmediateSelect(characterId: string) {
    setSelectedImmediateIds((prev) => {
      const next = new Set(prev);
      if (next.has(characterId)) next.delete(characterId);
      else next.add(characterId);
      return next;
    });
  }

  function handleTriggerImmediatePost() {
    if (selectedImmediateIds.size === 0 || postingImmediate) return;
    const ids = Array.from(selectedImmediateIds);
    setPostingImmediate(true);
    setShowImmediatePicker(false);
    setSelectedImmediateIds(new Set());
    triggerXhsImmediateCharacterPost(worldviewId, ids, ownerUserId);
    onNotice?.(`已安排 ${ids.length} 位角色在后台发小红书笔记`);
  }

  function handleConfirmReset() {
    const saved = saveXhsAutoActivityConfig(worldviewId, { ...DEFAULT_XHS_AUTO_ACTIVITY_CONFIG });
    setConfig(saved);
    setConfirmResetOpen(false);
    onNotice?.("已恢复小红书互动设置为默认值");
  }

  return (
    <div className="xhs-interaction-settings-overlay" role="dialog" aria-modal="true" aria-label="小红书互动设置">
      <PageShell
        title="小红书互动设置"
        onBack={onBack}
        className="xhs-interaction-settings-shell"
      >
      <div className="page-menu profile-settings-menu xhs-interaction-settings-body">
        {/* 顶栏总开关与状态提示 */}
        <div className="menu-group">
          <div className="menu-item">
            <SettingsIcon icon={Sparkles} color={CONTENT_APP_ACCENTS.moments} />
            <div className="menu-label-group">
              <span className="menu-label">小红书定时自动活跃</span>
              <span className="menu-desc">
                {config.enabled
                  ? `已开启（${worldConfig.name}）· 前台活跃时串行限频运行，防烧 Token`
                  : "默认关闭 · 关闭时零定时 LLM 消耗；手动发帖与「立即发帖」不受影响"}
              </span>
            </div>
            <div className="menu-right">
              <Toggle
                checked={config.enabled}
                onChange={(checked) => {
                  update({ enabled: checked });
                  onNotice?.(checked ? "已开启小红书定时自动活跃" : "已关闭小红书定时自动活跃");
                }}
              />
            </div>
          </div>
          <div className="menu-item">
            <SettingsIcon icon={Link2} color={CONTENT_APP_ACCENTS.chat} />
            <div className="menu-label-group">
              <span className="menu-label">优先联动角色关系网</span>
              <span className="menu-desc">
                刷帖优先看到有关系的角色帖子并注入双方关系；主角色发帖/补评时优先安排关联重要 NPC 现身评论区
              </span>
            </div>
            <div className="menu-right">
              <Toggle
                checked={config.prioritizeRelationNetwork !== false}
                onChange={(checked) => {
                  update({ prioritizeRelationNetwork: checked });
                  onNotice?.(checked ? "已开启角色关系网联动" : "已关闭角色关系网联动");
                }}
              />
            </div>
          </div>
          {excludedCount > 0 ? (
            <div className="menu-item xhs-interaction-world-note">
              <SettingsIcon icon={Users} color={BINDING_ACCENTS.worldBook} />
              <div className="menu-label-group">
                <span className="menu-label">当前世界角色隔离生效中</span>
                <span className="menu-desc">
                  参与当前世界 {worldCharacters.length} 人，已排除 {excludedCount} 人（仅参与角色会定时活跃）
                </span>
              </div>
            </div>
          ) : null}
        </div>

        {/* 自动发帖 & 自动刷帖角色勾选子区 */}
        <div className="menu-group">
          <div
            className="menu-item"
            onClick={() => setShowAutoPostList(prev => !prev)}
            style={{ cursor: "pointer" }}
          >
            <SettingsIcon icon={Radio} color={CONTENT_APP_ACCENTS.moments} />
            <div className="menu-label-group">
              <span className="menu-label">自动发帖角色</span>
              <span className="menu-desc">
                {activeAutoPostCount > 0
                  ? `已开启 ${activeAutoPostCount} / ${worldCharacters.length} 位参与角色按间隔发小红书`
                  : "尚未勾选任何角色（点击展开选择）"}
              </span>
            </div>
            <div className="menu-right">
              <ChevronRight size={16} style={showAutoPostList ? { transform: "rotate(90deg)" } : undefined} />
            </div>
          </div>
          {showAutoPostList ? (
            <>
              {worldCharacters.length > 0 ? (
                <div className="menu-item xhs-interaction-batch-row">
                  <span className="menu-desc">快速操作</span>
                  <div className="xhs-interaction-batch-btns">
                    <button
                      type="button"
                      onClick={() => update({ autoPostCharacterIds: worldCharacters.map(c => c.id) })}
                    >
                      全选
                    </button>
                    <button
                      type="button"
                      onClick={() => update({ autoPostCharacterIds: [] })}
                    >
                      清空
                    </button>
                  </div>
                </div>
              ) : null}
              {worldCharacters.length === 0 ? (
                <div className="menu-item">
                  <div className="menu-label-group">
                    <span className="menu-desc">当前世界暂无参与角色，请先在「参与此世界的角色」勾选</span>
                  </div>
                </div>
              ) : (
                worldCharacters.map((ch) => {
                  const avatar = resolveChatCharacterAvatar(ch);
                  return (
                    <div key={ch.id} className="menu-item" style={{ cursor: "default" }}>
                      <div className="xhs-interaction-char-avatar">
                        {avatar ? <img src={avatar} alt="" /> : <span>{ch.name.slice(0, 1)}</span>}
                      </div>
                      <div className="menu-label-group">
                        <span className="menu-label">{ch.name}</span>
                      </div>
                      <div className="menu-right">
                        <Toggle
                          checked={autoPostSet.has(ch.id)}
                          onChange={checked => toggleAutoPostChar(ch.id, checked)}
                        />
                      </div>
                    </div>
                  );
                })
              )}
            </>
          ) : null}

          <div
            className="menu-item"
            onClick={() => setShowAutoBrowseList(prev => !prev)}
            style={{ cursor: "pointer" }}
          >
            <SettingsIcon icon={Compass} color={CONTENT_APP_ACCENTS.chat} />
            <div className="menu-label-group">
              <span className="menu-label">自动刷小红书角色</span>
              <span className="menu-desc">
                {activeAutoBrowseCount > 0
                  ? `已开启 ${activeAutoBrowseCount} / ${worldCharacters.length} 位角色定时巡检信息流、点赞评论`
                  : "尚未勾选任何角色（点击展开选择）"}
              </span>
            </div>
            <div className="menu-right">
              <ChevronRight size={16} style={showAutoBrowseList ? { transform: "rotate(90deg)" } : undefined} />
            </div>
          </div>
          {showAutoBrowseList ? (
            <>
              {worldCharacters.length > 0 ? (
                <div className="menu-item xhs-interaction-batch-row">
                  <span className="menu-desc">快速操作</span>
                  <div className="xhs-interaction-batch-btns">
                    <button
                      type="button"
                      onClick={() => update({ autoBrowseCharacterIds: worldCharacters.map(c => c.id) })}
                    >
                      全选
                    </button>
                    <button
                      type="button"
                      onClick={() => update({ autoBrowseCharacterIds: [] })}
                    >
                      清空
                    </button>
                  </div>
                </div>
              ) : null}
              {worldCharacters.length === 0 ? (
                <div className="menu-item">
                  <div className="menu-label-group">
                    <span className="menu-desc">当前世界暂无参与角色</span>
                  </div>
                </div>
              ) : (
                worldCharacters.map((ch) => {
                  const avatar = resolveChatCharacterAvatar(ch);
                  return (
                    <div key={ch.id} className="menu-item" style={{ cursor: "default" }}>
                      <div className="xhs-interaction-char-avatar">
                        {avatar ? <img src={avatar} alt="" /> : <span>{ch.name.slice(0, 1)}</span>}
                      </div>
                      <div className="menu-label-group">
                        <span className="menu-label">{ch.name}</span>
                      </div>
                      <div className="menu-right">
                        <Toggle
                          checked={autoBrowseSet.has(ch.id)}
                          onChange={checked => toggleAutoBrowseChar(ch.id, checked)}
                        />
                      </div>
                    </div>
                  );
                })
              )}
            </>
          ) : null}
        </div>

        {/* 立即发帖快捷入口 */}
        <div className="menu-group">
          <div
            className="menu-item"
            onClick={() => setShowImmediatePicker(prev => !prev)}
            style={{ cursor: "pointer" }}
          >
            <SettingsIcon icon={Send} color={CONTENT_APP_ACCENTS.chat} />
            <div className="menu-label-group">
              <span className="menu-label">立即发帖</span>
              <span className="menu-desc">
                {postingImmediate ? "后台发帖任务进行中..." : "选择参与当前世界的角色立即发一条小红书（不受总开关限制）"}
              </span>
            </div>
            {showImmediatePicker && selectedImmediateIds.size > 0 ? (
              <button
                type="button"
                className="ui-btn ui-btn-success ts-12"
                style={{ padding: "4px 12px" }}
                onClick={(e) => {
                  e.stopPropagation();
                  handleTriggerImmediatePost();
                }}
              >
                发帖 ({selectedImmediateIds.size})
              </button>
            ) : (
              <ChevronRight size={16} style={showImmediatePicker ? { transform: "rotate(90deg)" } : undefined} />
            )}
          </div>
          {showImmediatePicker ? (
            worldCharacters.length === 0 ? (
              <div className="menu-item">
                <div className="menu-label-group">
                  <span className="menu-desc">当前世界暂无可发帖角色</span>
                </div>
              </div>
            ) : (
              <div className="xhs-interaction-avatar-grid">
                {worldCharacters.map((ch) => {
                  const selected = selectedImmediateIds.has(ch.id);
                  const avatar = resolveChatCharacterAvatar(ch);
                  return (
                    <button
                      key={ch.id}
                      type="button"
                      className={`xhs-interaction-grid-item ${selected ? "is-selected" : ""}`}
                      onClick={() => toggleImmediateSelect(ch.id)}
                    >
                      <div className="xhs-interaction-grid-avatar">
                        {avatar ? <img src={avatar} alt="" /> : <span>{ch.name.slice(0, 1)}</span>}
                      </div>
                      <span>{ch.name}</span>
                    </button>
                  );
                })}
              </div>
            )
          ) : null}
        </div>

        {/* 时间与延迟滑块组 */}
        <div className="menu-group">
          <SliderRow
            icon={Radio}
            color={CONTENT_APP_ACCENTS.moments}
            label="最短自动发帖间隔"
            desc={`当前范围：${formatDurationMinutes(config.postIntervalMinMinutes)} - ${formatDurationMinutes(config.postIntervalMaxMinutes)}`}
            value={config.postIntervalMinMinutes}
            valueLabel={formatDurationMinutes(config.postIntervalMinMinutes)}
            min={5}
            max={1440}
            step={5}
            onChange={v => update({
              postIntervalMinMinutes: v,
              postIntervalMaxMinutes: Math.max(v, config.postIntervalMaxMinutes),
            })}
          />
          <SliderRow
            icon={Clock}
            color={BINDING_ACCENTS.voice}
            label="最长自动发帖间隔"
            desc="自动发帖随机等待时间上限"
            value={config.postIntervalMaxMinutes}
            valueLabel={formatDurationMinutes(config.postIntervalMaxMinutes)}
            min={10}
            max={2880}
            step={10}
            onChange={v => update({ postIntervalMaxMinutes: Math.max(v, config.postIntervalMinMinutes) })}
          />
          <SliderRow
            icon={Compass}
            color={CONTENT_APP_ACCENTS.calendar}
            label="自动刷帖检查间隔"
            desc="开启自动刷小红书的角色每隔多久巡检一次信息流"
            value={config.browseIntervalMinutes}
            valueLabel={formatDurationMinutes(config.browseIntervalMinutes)}
            min={2}
            max={240}
            step={2}
            onChange={v => update({ browseIntervalMinutes: v })}
          />
        </div>

        <div className="menu-group">
          <SliderRow
            icon={MessageSquare}
            color={CONTENT_APP_ACCENTS.chat}
            label="首条评论延迟"
            desc="发帖后第一条评论的等待时间"
            value={config.firstCommentDelaySec}
            valueLabel={`${config.firstCommentDelaySec}秒`}
            min={5}
            max={600}
            step={5}
            onChange={v => update({ firstCommentDelaySec: v })}
          />
          <SliderRow
            icon={MessageSquareDashed}
            color={CONTENT_APP_ACCENTS.group_chat}
            label="后续评论间隔"
            desc="连续评论之间的等待时间"
            value={config.commentGapSec}
            valueLabel={`${config.commentGapSec}秒`}
            min={5}
            max={300}
            step={5}
            onChange={v => update({ commentGapSec: v })}
          />
          <SliderRow
            icon={Clock}
            color={CONTENT_APP_ACCENTS.calendar}
            label="NPC 互动延迟"
            desc="路人 NPC 产生互动的等待时间"
            value={config.npcReactionDelayMin}
            valueLabel={`${config.npcReactionDelayMin}分钟`}
            min={1}
            max={60}
            step={1}
            onChange={v => update({ npcReactionDelayMin: v })}
          />
          <SliderRow
            icon={Bell}
            color={BINDING_ACCENTS.embedding}
            label="角色回复 NPC 评论延迟"
            desc="角色回复路人评论前的等待时间"
            value={config.replyDelaySec}
            valueLabel={`${config.replyDelaySec}秒`}
            min={1}
            max={60}
            step={1}
            onChange={v => update({ replyDelaySec: v })}
          />
        </div>

        {/* 6 项互动概率滑块组 */}
        <div className="menu-group">
          <SliderRow
            icon={Eye}
            color={BINDING_ACCENTS.api}
            label="其他角色刷到帖子的概率"
            desc="角色刷信息流时刷到近期新笔记的概率"
            value={config.seePostProb}
            valueLabel={`${config.seePostProb}%`}
            min={0}
            max={100}
            step={5}
            onChange={v => update({ seePostProb: v })}
          />
          <SliderRow
            icon={ThumbsUp}
            color={CONTENT_APP_ACCENTS.shopping}
            label="其他角色点赞的概率"
            desc="角色刷到笔记后顺手点赞的概率"
            value={config.likeProb}
            valueLabel={`${config.likeProb}%`}
            min={0}
            max={100}
            step={5}
            onChange={v => update({ likeProb: v })}
          />
          <SliderRow
            icon={MessageSquare}
            color={CONTENT_APP_ACCENTS.chat}
            label="其他角色评论/回复的概率"
            desc="角色刷到笔记后发表评论或回复的概率"
            value={config.commentProb}
            valueLabel={`${config.commentProb}%`}
            min={0}
            max={100}
            step={5}
            onChange={v => update({ commentProb: v })}
          />
          <SliderRow
            icon={Heart}
            color={CONTENT_APP_ACCENTS.moments}
            label="发帖角色回复评论的概率"
            desc="原帖作者收到评论后主动回评的积极度"
            value={config.authorReplyProb}
            valueLabel={`${config.authorReplyProb}%`}
            min={0}
            max={100}
            step={5}
            onChange={v => update({ authorReplyProb: v })}
          />
          <SliderRow
            icon={Users}
            color={BINDING_ACCENTS.worldBook}
            label="其他 NPC 评论/回复的概率"
            desc="路人网友参与帖子评论区接梗回复的概率"
            value={config.npcCommentProb}
            valueLabel={`${config.npcCommentProb}%`}
            min={0}
            max={100}
            step={5}
            onChange={v => update({ npcCommentProb: v })}
          />
          <SliderRow
            icon={Tv}
            color={BINDING_ACCENTS.preset}
            label="关注对象开播后进房观看权重"
            desc="角色收到关注对象开播提醒后点进直播间观看的概率参考"
            value={config.liveWatchProb}
            valueLabel={`${config.liveWatchProb}%`}
            min={0}
            max={100}
            step={5}
            onChange={v => update({ liveWatchProb: v })}
          />
        </div>

        {/* 底部恢复默认 */}
        <div className="menu-group">
          <button
            type="button"
            className="menu-item"
            onClick={() => setConfirmResetOpen(true)}
          >
            <SettingsIcon icon={RotateCcw} color={BINDING_ACCENTS.regex} />
            <div className="menu-label-group">
              <span className="menu-label menu-label-danger">恢复默认</span>
            </div>
          </button>
        </div>
      </div>

      </PageShell>

      {confirmResetOpen ? (
        <div className="xhs-modal-backdrop xhs-interaction-confirm-backdrop" onClick={() => setConfirmResetOpen(false)}>
          <section
            className="xhs-confirm-sheet"
            onClick={e => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="确认恢复默认设置"
          >
            <header>
              <strong>恢复默认互动设置？</strong>
              <button
                type="button"
                className="xhs-sheet-close-btn"
                onClick={() => setConfirmResetOpen(false)}
                aria-label="关闭"
              >
                ×
              </button>
            </header>
            <p>
              将重置当前世界「{worldConfig.name}」的定时自动活跃开关、角色勾选列表、所有时间间隔与 6 项互动概率为默认值。
            </p>
            <div className="xhs-confirm-actions">
              <button type="button" onClick={() => setConfirmResetOpen(false)}>取消</button>
              <button type="button" className="xhs-confirm-delete-btn" onClick={handleConfirmReset}>确认恢复</button>
            </div>
          </section>
        </div>
      ) : null}
    </div>
  );
}
