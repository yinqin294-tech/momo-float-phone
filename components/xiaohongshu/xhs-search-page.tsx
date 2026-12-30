"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronLeft,
  Compass,
  Flame,
  Hash,
  Heart,
  Loader2,
  Play,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  startXhsHotTrendsTask,
  startXhsTrendNotesTask,
  useXhsBgTask,
  xhsBgHotTrendsKey,
  xhsBgTrendNotesKey,
} from "@/lib/xiaohongshu-bg-tasks";
import type { Character } from "@/lib/character-types";
import {
  addXhsSearchHistory,
  clearXhsSearchHistory,
  listNotesForHotTrend,
  listNotesForTopicTag,
  removeXhsSearchHistory,
  resolveXhsAccountAvatar,
  searchXhsComprehensive,
} from "@/lib/xiaohongshu-v2-storage";
import type {
  XhsAccountProfile,
  XhsContentBucket,
  XhsHotTrend,
  XhsNoteV2,
} from "@/lib/xiaohongshu-v2-types";

type XhsSearchSubTab = "all" | "notes" | "accounts" | "topics";

type XhsSearchPageProps = {
  ownerUserId: string;
  contentBucket: XhsContentBucket;
  characters?: Character[];
  chatUserAvatarUrl?: string;
  initialQuery?: string;
  initialTrend?: XhsHotTrend | null;
  initialTopicTag?: string | null;
  getNoteAvatar: (note: XhsNoteV2) => string;
  imageMap: Record<string, string>;
  onOpenNote: (noteId: string) => void;
  onOpenAccount: (account: XhsAccountProfile) => void;
  onOpenCharacterCircle: () => void;
  onOpenComposeWithTag: (tag: string) => void;
  onDataChanged: () => void;
  onClose: () => void;
  onNotice?: (message: string) => void;
};

function formatCompact(value: number): string {
  if (value >= 10000) return `${(value / 10000).toFixed(value >= 100000 ? 0 : 1).replace(/\.0$/, "")}万`;
  if (value >= 1000) return `${(value / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(Math.max(0, Math.round(value)));
}

function getCategoryLabel(category: XhsHotTrend["category"]): string {
  if (category === "world") return "世界热点";
  if (category === "character") return "圈内动态";
  if (category === "user_viral") return "爆款热议";
  if (category === "live_clip") return "直播名场面";
  return "全网热梗";
}

function splitTwoColumns<T>(items: T[]): [T[], T[]] {
  const left: T[] = [];
  const right: T[] = [];
  items.forEach((item, idx) => {
    if (idx % 2 === 0) left.push(item);
    else right.push(item);
  });
  return [left, right];
}

export function XhsSearchPage({
  ownerUserId,
  contentBucket,
  characters = [],
  chatUserAvatarUrl,
  initialQuery = "",
  initialTrend = null,
  initialTopicTag = null,
  getNoteAvatar,
  imageMap,
  onOpenNote,
  onOpenAccount,
  onOpenCharacterCircle,
  onOpenComposeWithTag,
  onDataChanged,
  onClose,
  onNotice,
}: XhsSearchPageProps) {
  const [inputValue, setInputValue] = useState(initialQuery);
  const [submittedQuery, setSubmittedQuery] = useState(initialQuery.trim());
  const [activeTab, setActiveTab] = useState<XhsSearchSubTab>("all");
  const [activeTrend, setActiveTrend] = useState<XhsHotTrend | null>(initialTrend);
  const [activeTopicTag, setActiveTopicTag] = useState<string | null>(initialTopicTag);
  const [errorText, setErrorText] = useState("");
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const hotTrends = contentBucket.hotTrends ?? [];
  const searchHistory = contentBucket.searchHistory ?? [];

  // 如果进入的 activeTrend 在 bucket 中已更新，保持同步引用
  const syncedActiveTrend = useMemo(() => {
    if (!activeTrend) return null;
    return hotTrends.find(t => t.id === activeTrend.id) ?? activeTrend;
  }, [activeTrend, hotTrends]);

  const trendsTask = useXhsBgTask(xhsBgHotTrendsKey(ownerUserId));
  const topicNotesTask = useXhsBgTask(
    syncedActiveTrend ? xhsBgTrendNotesKey(ownerUserId, syncedActiveTrend.id) : null,
  );
  const loadingTrends = trendsTask?.status === "running";
  const loadingTopicNotes = topicNotesTask?.status === "running";

  const searchResult = useMemo(() => {
    if (!submittedQuery) return null;
    return searchXhsComprehensive(ownerUserId, submittedQuery);
  }, [ownerUserId, submittedQuery, contentBucket.updatedAt]);

  const topicNotes = useMemo<XhsNoteV2[]>(() => {
    if (syncedActiveTrend) return listNotesForHotTrend(ownerUserId, syncedActiveTrend);
    if (activeTopicTag) return listNotesForTopicTag(ownerUserId, activeTopicTag);
    return [];
  }, [ownerUserId, syncedActiveTrend, activeTopicTag, contentBucket.updatedAt]);

  // 打开某热搜词条时，若该词条下匹配笔记不足 3 篇，自动按需补全讨论流（后台静默闭环，退出搜索页也不中断）
  useEffect(() => {
    if (!syncedActiveTrend) return;
    const currentNotes = listNotesForHotTrend(ownerUserId, syncedActiveTrend);
    if (currentNotes.length >= 3 || loadingTopicNotes) return;
    setErrorText("");
    startXhsTrendNotesTask({
      ownerUserId,
      trend: syncedActiveTrend,
    })
      .then((added) => {
        if (!mountedRef.current) return;
        if (added.length > 0) {
          onDataChanged();
        }
      })
      .catch((err) => {
        if (!mountedRef.current) return;
        const msg = err instanceof Error ? err.message : "补全热搜讨论失败";
        setErrorText(msg);
      });
    // 仅在切换具体 trend.id 时触发自动按需补全
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncedActiveTrend?.id, ownerUserId]);

  function handleSubmitSearch(raw?: string) {
    const target = (raw !== undefined ? raw : inputValue).trim();
    setActiveTrend(null);
    setActiveTopicTag(null);
    setInputValue(target);
    setSubmittedQuery(target);
    setErrorText("");
    if (target) {
      addXhsSearchHistory(ownerUserId, target);
      onDataChanged();
    }
  }

  async function handleRefreshHotTrends() {
    if (loadingTrends) return;
    setErrorText("");
    try {
      const next = await startXhsHotTrendsTask({ ownerUserId });
      if (!mountedRef.current) return;
      onDataChanged();
      onNotice?.(`已刷新 ${next.length} 条小红书实时热搜`);
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : "刷新热搜失败";
      setErrorText(msg);
      onNotice?.(msg);
    }
  }

  async function handleFillMoreTopicNotes() {
    if (!syncedActiveTrend || loadingTopicNotes) return;
    setErrorText("");
    try {
      const added = await startXhsTrendNotesTask({
        ownerUserId,
        trend: syncedActiveTrend,
      });
      if (!mountedRef.current) return;
      onDataChanged();
      if (added.length > 0) {
        onNotice?.(`已为「${syncedActiveTrend.keyword}」补全 ${added.length} 篇讨论`);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : "补全话题内容失败";
      setErrorText(msg);
      onNotice?.(msg);
    }
  }

  function renderNoteGrid(notes: XhsNoteV2[]) {
    if (notes.length === 0) return null;
    const [left, right] = splitTwoColumns(notes);
    const renderCard = (note: XhsNoteV2) => {
      const imgUrl = note.imageAssetId ? imageMap[note.imageAssetId] : "";
      return (
        <button
          key={note.id}
          type="button"
          className="xhs-search-note-card"
          onClick={() => onOpenNote(note.id)}
        >
          <div className={`xhs-search-note-cover cp-xhs-cover--${note.tone}`}>
            {imgUrl ? (
              <img src={imgUrl} alt="" />
            ) : (
              <span className="xhs-search-note-cover-copy">
                {note.type === "video"
                  ? (note.videoDescription || note.title).slice(0, 42)
                  : (note.imageDescription || note.coverIcon).slice(0, 42)}
              </span>
            )}
            {note.type === "video" ? (
              <span className="xhs-search-video-pill">
                <Play size={10} fill="currentColor" />
                视频
              </span>
            ) : null}
          </div>
          <div className="xhs-search-note-body">
            <strong>{note.title}</strong>
            <div className="xhs-search-note-foot">
              <div className="xhs-search-note-author">
                <img src={getNoteAvatar(note)} alt="" />
                <span>{note.authorName}</span>
              </div>
              <em>
                <Heart size={11} />
                {formatCompact(note.likeCount)}
              </em>
            </div>
          </div>
        </button>
      );
    };

    return (
      <div className="xhs-search-waterfall">
        <div className="xhs-search-waterfall-col">{left.map(renderCard)}</div>
        <div className="xhs-search-waterfall-col">{right.map(renderCard)}</div>
      </div>
    );
  }

  const isTopicView = Boolean(syncedActiveTrend || activeTopicTag);
  const currentTopicTitle = syncedActiveTrend?.keyword || activeTopicTag || "";

  return (
    <section className="xhs-search-page" role="region" aria-label="小红书综合搜索与热搜">
      <header className="xhs-search-header">
        <button
          type="button"
          className="xhs-search-back-btn"
          onClick={() => {
            if (isTopicView) {
              setActiveTrend(null);
              setActiveTopicTag(null);
              setErrorText("");
              return;
            }
            if (submittedQuery) {
              setSubmittedQuery("");
              setInputValue("");
              return;
            }
            onClose();
          }}
          aria-label="返回"
        >
          <ChevronLeft size={22} strokeWidth={2.2} />
        </button>

        <form
          className="xhs-search-input-pill"
          onSubmit={(e) => {
            e.preventDefault();
            handleSubmitSearch();
          }}
        >
          <Search size={15} />
          <input
            value={inputValue}
            onChange={e => setInputValue(e.target.value)}
            placeholder="搜小红书号、用户、笔记、话题..."
            autoFocus={!initialTrend && !initialTopicTag}
          />
          {inputValue ? (
            <button
              type="button"
              className="xhs-search-clear-x"
              onClick={() => {
                setInputValue("");
                setSubmittedQuery("");
              }}
              aria-label="清空搜索词"
            >
              <X size={14} />
            </button>
          ) : null}
        </form>

        <button
          type="button"
          className="xhs-search-submit-btn"
          onClick={() => handleSubmitSearch()}
        >
          搜索
        </button>
      </header>

      <div className="xhs-search-scroll">
        {errorText ? <div className="xhs-onboarding-error">{errorText}</div> : null}

        {isTopicView ? (
          <div className="xhs-topic-view">
            <div className="xhs-topic-hero">
              <div className="xhs-topic-hero-top">
                <div className="xhs-topic-hero-title">
                  <Hash size={17} />
                  <h2>{currentTopicTitle}</h2>
                  {syncedActiveTrend?.badge ? (
                    <span className={`xhs-trend-badge is-${syncedActiveTrend.badge}`}>
                      {syncedActiveTrend.badge}
                    </span>
                  ) : null}
                </div>
                {syncedActiveTrend ? (
                  <span className="xhs-topic-heat">
                    <Flame size={13} />
                    {formatCompact(syncedActiveTrend.heatValue)} 热度
                  </span>
                ) : null}
              </div>
              {syncedActiveTrend?.summary ? (
                <p className="xhs-topic-summary">{syncedActiveTrend.summary}</p>
              ) : null}
              <div className="xhs-topic-actions">
                <button
                  type="button"
                  className="xhs-topic-primary-btn"
                  onClick={() => onOpenComposeWithTag(currentTopicTitle)}
                >
                  <Sparkles size={14} />
                  参与话题发笔记
                </button>
                {syncedActiveTrend ? (
                  <button
                    type="button"
                    className="xhs-topic-ghost-btn"
                    onClick={() => void handleFillMoreTopicNotes()}
                    disabled={loadingTopicNotes}
                  >
                    {loadingTopicNotes ? <Loader2 size={14} className="cp-spin" /> : <RefreshCw size={14} />}
                    {loadingTopicNotes ? "正在补全讨论..." : "刷新 / 补全讨论"}
                  </button>
                ) : null}
              </div>
            </div>

            {loadingTopicNotes && topicNotes.length === 0 ? (
              <div className="xhs-search-loading-box">
                <Loader2 size={20} className="cp-spin" />
                <span>正在按当前世界观生成该话题下的真实讨论与文字版视频...</span>
              </div>
            ) : topicNotes.length === 0 ? (
              <div className="xhs-v2-empty-hint">该话题下暂无讨论笔记，点击上方按钮参与或补全讨论</div>
            ) : (
              renderNoteGrid(topicNotes)
            )}
          </div>
        ) : submittedQuery && searchResult ? (
          <div className="xhs-search-results-wrap">
            <div className="xhs-search-tabs" role="tablist">
              {([
                { id: "all", label: "综合" },
                { id: "notes", label: `笔记 ${searchResult.notes.length}` },
                { id: "accounts", label: `账号 ${searchResult.accounts.length}` },
                { id: "topics", label: `话题 ${searchResult.topics.length}` },
              ] as const).map(tab => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === tab.id}
                  className={activeTab === tab.id ? "is-active" : ""}
                  onClick={() => setActiveTab(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {(activeTab === "all" || activeTab === "accounts") && searchResult.accounts.length > 0 ? (
              <section className="xhs-search-block">
                <div className="xhs-search-block-head">
                  <strong>相关账号</strong>
                  <span>{searchResult.accounts.length} 位</span>
                </div>
                <div className="xhs-v2-account-list">
                  {searchResult.accounts
                    .slice(0, activeTab === "all" ? 4 : 30)
                    .map(({ account, matchedBy }) => (
                      <button
                        key={account.id}
                        type="button"
                        className="xhs-v2-account-row xhs-v2-account-pick"
                        onClick={() => onOpenAccount(account)}
                      >
                        <img
                          src={resolveXhsAccountAvatar(account, characters, { imageMap, chatUserAvatarUrl })}
                          alt=""
                          className="xhs-v2-account-avatar"
                        />
                        <div className="xhs-v2-account-meta">
                          <div>
                            <strong>{account.nickname}</strong>
                            {matchedBy === "xhsId_exact" ? (
                              <span className="xhs-v2-kind-pill is-exact">精准搜号</span>
                            ) : null}
                          </div>
                          <em>
                            小红书号：{account.xhsId} · 粉丝 {formatCompact(account.followerCount)}
                          </em>
                        </div>
                      </button>
                    ))}
                </div>
              </section>
            ) : null}

            {(activeTab === "all" || activeTab === "topics") && searchResult.topics.length > 0 ? (
              <section className="xhs-search-block">
                <div className="xhs-search-block-head">
                  <strong>相关话题</strong>
                  <span>{searchResult.topics.length} 个</span>
                </div>
                <div className="xhs-search-topic-list">
                  {searchResult.topics
                    .slice(0, activeTab === "all" ? 4 : 20)
                    .map(topic => (
                      <button
                        key={topic.tag}
                        type="button"
                        className="xhs-search-topic-row"
                        onClick={() => {
                          if (topic.trend) {
                            setActiveTrend(topic.trend);
                            setActiveTopicTag(null);
                          } else {
                            setActiveTrend(null);
                            setActiveTopicTag(topic.tag);
                          }
                        }}
                      >
                        <span className="xhs-search-topic-icon">
                          <Hash size={14} />
                        </span>
                        <div>
                          <strong>{topic.tag}</strong>
                          <span>
                            {topic.trend
                              ? `${formatCompact(topic.trend.heatValue)} 热度 · ${topic.trend.summary.slice(0, 26)}`
                              : `${topic.noteCount} 篇笔记 · ${formatCompact(topic.totalLikes)} 赞`}
                          </span>
                        </div>
                      </button>
                    ))}
                </div>
              </section>
            ) : null}

            {(activeTab === "all" || activeTab === "notes") ? (
              <section className="xhs-search-block">
                <div className="xhs-search-block-head">
                  <strong>相关笔记</strong>
                  <span>{searchResult.notes.length} 篇</span>
                </div>
                {searchResult.notes.length === 0 ? (
                  <div className="xhs-v2-empty-hint">
                    未找到包含「{submittedQuery}」的笔记，试试切换其他关键词或去角色圈探索
                  </div>
                ) : (
                  renderNoteGrid(searchResult.notes)
                )}
              </section>
            ) : null}

            {activeTab === "accounts" && searchResult.accounts.length === 0 ? (
              <div className="xhs-v2-empty-hint">未找到匹配的小红书号或用户</div>
            ) : null}
            {activeTab === "topics" && searchResult.topics.length === 0 ? (
              <div className="xhs-v2-empty-hint">未找到匹配的话题标签</div>
            ) : null}
          </div>
        ) : (
          <div className="xhs-search-discover-wrap">
            {searchHistory.length > 0 ? (
              <section className="xhs-search-block">
                <div className="xhs-search-block-head">
                  <strong>历史记录</strong>
                  <button
                    type="button"
                    className="xhs-search-text-action"
                    onClick={() => {
                      clearXhsSearchHistory(ownerUserId);
                      onDataChanged();
                    }}
                  >
                    <Trash2 size={13} />
                    清空
                  </button>
                </div>
                <div className="xhs-search-history-chips">
                  {searchHistory.map(item => (
                    <div key={item} className="xhs-history-chip">
                      <button type="button" onClick={() => handleSubmitSearch(item)}>
                        {item}
                      </button>
                      <button
                        type="button"
                        className="xhs-history-chip-del"
                        onClick={() => {
                          removeXhsSearchHistory(ownerUserId, item);
                          onDataChanged();
                        }}
                        aria-label={`删除历史记录 ${item}`}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              </section>
            ) : null}

            <button
              type="button"
              className="xhs-search-circle-banner"
              onClick={onOpenCharacterCircle}
            >
              <div className="xhs-search-circle-banner-icon">
                <Compass size={18} />
              </div>
              <div>
                <strong>角色圈 · 探索 TA 的小红书</strong>
                <span>首次点击按需走预设加载，或输入精确小红书号直达主页</span>
              </div>
            </button>

            <section className="xhs-hot-trends-card">
              <div className="xhs-hot-trends-head">
                <div className="xhs-hot-trends-title">
                  <Flame size={16} />
                  <strong>小红书热点</strong>
                  <span>实时</span>
                </div>
                <button
                  type="button"
                  className="xhs-hot-refresh-btn"
                  onClick={() => void handleRefreshHotTrends()}
                  disabled={loadingTrends}
                >
                  {loadingTrends ? <Loader2 size={13} className="cp-spin" /> : <RefreshCw size={13} />}
                  {loadingTrends ? "刷新中..." : "换一批"}
                </button>
              </div>

              {hotTrends.length === 0 ? (
                <div className="xhs-hot-empty">
                  <p>还没有生成当前世界观的小红书实时热搜</p>
                  <button
                    type="button"
                    className="xhs-topic-primary-btn"
                    onClick={() => void handleRefreshHotTrends()}
                    disabled={loadingTrends}
                  >
                    {loadingTrends ? <Loader2 size={14} className="cp-spin" /> : <Flame size={14} />}
                    {loadingTrends ? "正在拉取实时热搜..." : "立即生成实时热搜榜"}
                  </button>
                </div>
              ) : (
                <div className="xhs-hot-trends-list">
                  {hotTrends.map((trend, idx) => (
                    <button
                      key={trend.id}
                      type="button"
                      className="xhs-hot-trend-row"
                      onClick={() => {
                        setActiveTrend(trend);
                        setActiveTopicTag(null);
                      }}
                    >
                      <span className={`xhs-hot-rank ${idx < 3 ? `is-top-${idx + 1}` : ""}`}>
                        {idx + 1}
                      </span>
                      <div className="xhs-hot-trend-copy">
                        <div className="xhs-hot-trend-line">
                          <strong>{trend.keyword}</strong>
                          {trend.badge ? (
                            <span className={`xhs-trend-badge is-${trend.badge}`}>
                              {trend.badge}
                            </span>
                          ) : null}
                        </div>
                        <p>{trend.summary}</p>
                      </div>
                      <div className="xhs-hot-trend-right">
                        <em>{formatCompact(trend.heatValue)}</em>
                        <span>{getCategoryLabel(trend.category)}</span>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </section>
          </div>
        )}
      </div>
    </section>
  );
}
