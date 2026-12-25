"use client";

import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { ChevronLeft, Moon, Sun } from "lucide-react";
import { ACTIVE_USER_UPDATED_EVENT } from "@/lib/chat-scope-storage";
import { hydrateReadingStorage } from "@/lib/reading-storage";
import type { Book } from "@/lib/reading-types";
import {
  DEFAULT_READING_APPEARANCE,
  loadReadingAppearance,
  loadReadingBackground,
  loadReadingCustomFont,
  resolveReadingFontFamily,
  saveReadingAppearance,
  saveReadingBackground,
  saveReadingCustomFont,
  type ReadingAppearance,
} from "@/lib/reading-appearance";
import {
  NOVEL_UPDATED_EVENT,
  getNovelById,
  listNovelsForUser,
  loadNovelUserConfig,
  saveNovelUserConfig,
} from "@/lib/novel-storage";
import {
  DEFAULT_NOVEL_USER_CONFIG,
  type NovelBook,
  type NovelChapter,
  type NovelUiTheme,
  type NovelUserConfig,
} from "@/lib/novel-types";
import { ReadingShelf } from "./reading-shelf";
import { ReadingViewer } from "./reading-viewer";
import { NovelDiscoverPage, type ReadingHomeTab } from "./novel-discover-page";
import { NovelDetailPage } from "./novel-detail-page";
import { NovelReaderPage } from "./novel-reader-page";
import { NovelShareModal } from "./novel-share-modal";

type Props = {
  onClose: () => void;
  /** 阶段 3 聊天卡片直达指定同人文与章节 */
  initialNovelId?: string | null;
  initialChapterIndex?: number | null;
  onInitialNovelConsumed?: () => void;
};

type NovelViewState =
  | { view: "home" }
  | { view: "detail"; novel: NovelBook }
  | { view: "reader"; novel: NovelBook; chapterIndex: number };

export default function ReadingApp({
  onClose,
  initialNovelId,
  initialChapterIndex,
  onInitialNovelConsumed,
}: Props) {
  const [ready, setReady] = useState(false);
  const [homeTab, setHomeTab] = useState<ReadingHomeTab>("discover");
  const [userConfig, setUserConfig] = useState<NovelUserConfig>(DEFAULT_NOVEL_USER_CONFIG);
  const [novels, setNovels] = useState<NovelBook[]>([]);
  const [viewState, setViewState] = useState<NovelViewState>({ view: "home" });
  const [sharePayload, setSharePayload] = useState<{ book: NovelBook; chapter?: NovelChapter | null } | null>(null);

  // ── 保留旧本地电子书（TXT/EPUB/PDF）状态，零破坏老书 ──
  const [activeLocalBook, setActiveLocalBook] = useState<Book | null>(null);
  const [appearance, setAppearance] = useState<ReadingAppearance>(DEFAULT_READING_APPEARANCE);
  const [backgroundUrl, setBackgroundUrl] = useState<string | null>(null);
  const [customFontFamily, setCustomFontFamily] = useState<string | undefined>(undefined);
  const lastLocalBookRef = useRef<Book | null>(null);
  const backgroundUrlRef = useRef<string | null>(null);
  const customFontUrlRef = useRef<string | null>(null);
  if (activeLocalBook) lastLocalBookRef.current = activeLocalBook;

  const updateBackgroundUrl = (nextUrl: string | null) => {
    if (backgroundUrlRef.current && backgroundUrlRef.current !== nextUrl) {
      URL.revokeObjectURL(backgroundUrlRef.current);
    }
    backgroundUrlRef.current = nextUrl;
    setBackgroundUrl(nextUrl);
  };

  const loadCustomFontFace = async (blob: Blob | null) => {
    if (customFontUrlRef.current) {
      URL.revokeObjectURL(customFontUrlRef.current);
      customFontUrlRef.current = null;
    }
    setCustomFontFamily(undefined);
    if (!blob) return;

    const url = URL.createObjectURL(blob);
    customFontUrlRef.current = url;
    const familyName = `AIVirtualPhoneReadingFont_${Date.now()}`;

    try {
      const face = new FontFace(familyName, `url("${url}")`);
      await face.load();
      document.fonts.add(face);
      setCustomFontFamily(`"${familyName}"`);
    } catch {
      setCustomFontFamily(undefined);
    }
  };

  const reloadNovelWorkspace = useCallback(async () => {
    const cfg = loadNovelUserConfig();
    setUserConfig(cfg);
    const list = await listNovelsForUser();
    setNovels(list);
    setViewState(prev => {
      if (prev.view === "home") return prev;
      const latest = list.find(item => item.id === prev.novel.id);
      if (!latest) return { view: "home" };
      if (prev.view === "detail") return { view: "detail", novel: latest };
      return { view: "reader", novel: latest, chapterIndex: prev.chapterIndex };
    });
  }, []);

  useEffect(() => {
    let active = true;
    Promise.all([hydrateReadingStorage(), reloadNovelWorkspace()]).then(() => {
      if (active) setReady(true);
    });
    setAppearance(loadReadingAppearance());
    void loadReadingBackground().then(blob => {
      if (active) updateBackgroundUrl(blob ? URL.createObjectURL(blob) : null);
    });
    void loadReadingCustomFont().then(blob => {
      if (active) void loadCustomFontFace(blob);
    });

    const handleUserSwitch = () => {
      setViewState({ view: "home" });
      void reloadNovelWorkspace();
    };
    const handleNovelUpdated = () => {
      void reloadNovelWorkspace();
    };

    window.addEventListener(ACTIVE_USER_UPDATED_EVENT, handleUserSwitch);
    window.addEventListener(NOVEL_UPDATED_EVENT, handleNovelUpdated);
    return () => {
      active = false;
      window.removeEventListener(ACTIVE_USER_UPDATED_EVENT, handleUserSwitch);
      window.removeEventListener(NOVEL_UPDATED_EVENT, handleNovelUpdated);
      if (backgroundUrlRef.current) URL.revokeObjectURL(backgroundUrlRef.current);
      if (customFontUrlRef.current) URL.revokeObjectURL(customFontUrlRef.current);
    };
  }, [reloadNovelWorkspace]);

  // 支持从外部（如阶段 3 聊天卡片）直达指定书与章节
  useEffect(() => {
    if (!ready || !initialNovelId) return;
    let active = true;
    void getNovelById(initialNovelId).then(found => {
      if (!active) return;
      if (found) {
        if (typeof initialChapterIndex === "number" && initialChapterIndex >= 0 && found.totalChapters > 0) {
          setViewState({
            view: "reader",
            novel: found,
            chapterIndex: Math.min(initialChapterIndex, found.totalChapters - 1),
          });
        } else {
          setViewState({ view: "detail", novel: found });
        }
      }
      onInitialNovelConsumed?.();
    });
    return () => {
      active = false;
    };
  }, [ready, initialNovelId, initialChapterIndex, onInitialNovelConsumed]);

  const handleSaveAppearance = async (
    nextAppearance: ReadingAppearance,
    options: {
      backgroundFile: File | null;
      clearBackground: boolean;
      customFontFile: File | null;
      clearCustomFont: boolean;
    },
  ) => {
    const normalized = saveReadingAppearance(nextAppearance);
    setAppearance(normalized);

    if (options.clearBackground) {
      await saveReadingBackground(null);
      updateBackgroundUrl(null);
      return;
    }

    if (options.backgroundFile) {
      await saveReadingBackground(options.backgroundFile);
      updateBackgroundUrl(URL.createObjectURL(options.backgroundFile));
    }

    if (options.clearCustomFont) {
      await saveReadingCustomFont(null);
      await loadCustomFontFace(null);
      return;
    }

    if (options.customFontFile) {
      await saveReadingCustomFont(options.customFontFile);
      await loadCustomFontFace(options.customFontFile);
    }
  };

  const handleBookUpdated = (updated: NovelBook) => {
    setNovels(prev => {
      const exists = prev.some(item => item.id === updated.id);
      const next = exists ? prev.map(item => (item.id === updated.id ? updated : item)) : [updated, ...prev];
      return next.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    });
    setViewState(prev => {
      if (prev.view === "detail" && prev.novel.id === updated.id) {
        return { view: "detail", novel: updated };
      }
      if (prev.view === "reader" && prev.novel.id === updated.id) {
        return { ...prev, novel: updated };
      }
      return prev;
    });
  };

  const handleToggleThemeFromLocal = () => {
    const nextTheme: NovelUiTheme =
      userConfig.uiTheme === "dark-atelier" ? "clean-site" : "dark-atelier";
    setUserConfig(saveNovelUserConfig({ uiTheme: nextTheme }));
  };

  const appearanceStyle = {
    ["--reading-font-family" as "--reading-font-family"]: resolveReadingFontFamily(
      appearance.fontFamily,
      customFontFamily,
    ),
    ["--reading-font-size" as "--reading-font-size"]: `${appearance.fontSize}px`,
    ["--reading-text-color" as "--reading-text-color"]: appearance.textColor,
    ["--reading-line-height" as "--reading-line-height"]: String(appearance.lineHeight),
    ["--reading-bg-image" as "--reading-bg-image"]: backgroundUrl ? `url("${backgroundUrl}")` : "none",
  } as CSSProperties;

  const hiddenViewerStyle = {
    position: "absolute",
    inset: 0,
    visibility: "hidden",
    pointerEvents: "none",
  } as CSSProperties;

  if (!ready) {
    return (
      <div
        className="novel-app-root"
        data-novel-theme={userConfig.uiTheme}
        style={{ alignItems: "center", justifyContent: "center" }}
      >
        <span style={{ fontSize: 13.5, opacity: 0.7 }}>正在进入同人站阅读空间…</span>
      </div>
    );
  }

  return (
    <div className="absolute inset-0" style={appearanceStyle}>
      {/* 第 1 层：发现 / 书架 / 本地电子书 */}
      {viewState.view === "home" && homeTab !== "local" && (
        <NovelDiscoverPage
          activeTab={homeTab}
          onChangeTab={setHomeTab}
          userConfig={userConfig}
          onUpdateConfig={setUserConfig}
          novels={novels}
          onRefreshNovels={reloadNovelWorkspace}
          onOpenNovel={book => setViewState({ view: "detail", novel: book })}
          onClose={onClose}
        />
      )}

      {/* 保留老用户的「本地电子书（TXT/EPUB/PDF）」完整体验，零破坏 */}
      {viewState.view === "home" && homeTab === "local" && !activeLocalBook && (
        <div className="novel-app-root" data-novel-theme={userConfig.uiTheme}>
          <header className="novel-header">
            <div className="novel-header-row">
              <button
                type="button"
                className="novel-icon-btn"
                onClick={onClose}
                aria-label="返回桌面"
              >
                <ChevronLeft size={19} />
              </button>
              <div className="novel-tabs" role="tablist">
                <button
                  type="button"
                  className="novel-tab-btn"
                  data-active={false}
                  onClick={() => setHomeTab("discover")}
                >
                  发现
                </button>
                <button
                  type="button"
                  className="novel-tab-btn"
                  data-active={false}
                  onClick={() => setHomeTab("shelf")}
                >
                  书架{novels.length > 0 ? ` · ${novels.length}` : ""}
                </button>
                <button
                  type="button"
                  className="novel-tab-btn"
                  data-active={true}
                  onClick={() => setHomeTab("local")}
                >
                  本地电子书
                </button>
              </div>
              <button
                type="button"
                className="novel-icon-btn"
                onClick={handleToggleThemeFromLocal}
                aria-label="切换阅读站主题"
              >
                {userConfig.uiTheme === "dark-atelier" ? <Sun size={16} /> : <Moon size={16} />}
              </button>
            </div>
          </header>
          <div style={{ position: "relative", flex: 1, minHeight: 0, overflow: "hidden", isolation: "isolate" }}>
            <ReadingShelf
              onOpenBook={setActiveLocalBook}
              onClose={() => setHomeTab("discover")}
              appearance={appearance}
              backgroundUrl={backgroundUrl}
              onSaveAppearance={handleSaveAppearance}
            />
          </div>
        </div>
      )}

      {/* 旧本地电子书阅读器保活 */}
      {lastLocalBookRef.current && (
        <div style={activeLocalBook ? undefined : hiddenViewerStyle} aria-hidden={!activeLocalBook}>
          <ReadingViewer book={lastLocalBookRef.current} onBack={() => setActiveLocalBook(null)} />
        </div>
      )}

      {/* 第 2 层：书籍详情与大纲页 */}
      {viewState.view === "detail" && (
        <NovelDetailPage
          book={viewState.novel}
          uiTheme={userConfig.uiTheme}
          onBack={() => setViewState({ view: "home" })}
          onBookUpdated={handleBookUpdated}
          onOpenReader={chapterIndex =>
            setViewState({ view: "reader", novel: viewState.novel, chapterIndex })
          }
          onShareBook={(book, chapter) => setSharePayload({ book, chapter })}
        />
      )}

      {/* 第 3 层：沉浸阅读页 + 互动评论区 */}
      {viewState.view === "reader" && (
        <NovelReaderPage
          book={viewState.novel}
          initialChapterIndex={viewState.chapterIndex}
          userConfig={userConfig}
          onUpdateConfig={setUserConfig}
          onBookUpdated={handleBookUpdated}
          onBack={() => setViewState({ view: "detail", novel: viewState.novel })}
          onShareBook={(book, chapter) => setSharePayload({ book, chapter })}
        />
      )}

      {/* 阶段 3 聊天联动：「发给角色一起看」分享弹层 */}
      {sharePayload && (
        <NovelShareModal
          book={sharePayload.book}
          chapter={sharePayload.chapter}
          uiTheme={userConfig.uiTheme}
          onClose={() => setSharePayload(null)}
        />
      )}
    </div>
  );
}
