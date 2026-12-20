"use client";

import { useEffect, useState } from "react";
import { BookOpen, CheckCheck, MapPin, Sparkles, X } from "lucide-react";
import {
  ACTIVE_USER_UPDATED_EVENT,
  CHAT_SCOPE_UPDATED_EVENT,
} from "@/lib/chat-scope-storage";
import {
  isEncounterCardVisibleToUser,
  loadWorldEncounterCards,
  markAllWorldEncounterCardsRead,
  markWorldEncounterCardRead,
  WORLD_STORY_CARDS_UPDATED_EVENT,
  WORLD_STORY_ENCOUNTER_EVENT,
  WORLD_STORY_OPEN_DRAWER_EVENT,
} from "@/lib/world-story-encounter";
import type { WorldEncounterCard } from "@/lib/world-schedule-types";

const TOAST_AUTO_HIDE_MS = 8_000;

function formatTimeShort(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * 阶段 D：非打断式世界偶遇通知条与事件卡抽屉。
 * - 新偶遇发生时在屏幕顶部滑出轻通知（绝不抢焦点、不中断当前聊天）；
 * - 点击通知或在地图页点「偶遇记录」时展开事件卡抽屉查看详情与写回结果。
 */
export function WorldStoryToast() {
  const [bannerCard, setBannerCard] = useState<WorldEncounterCard | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [activeCardId, setActiveCardId] = useState<string | null>(null);
  const [cards, setCards] = useState<WorldEncounterCard[]>([]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    setCards(loadWorldEncounterCards());

    let hideTimer: ReturnType<typeof setTimeout> | null = null;

    const onEncounter = (e: Event) => {
      const card = (e as CustomEvent<WorldEncounterCard>).detail;
      if (!card?.id) return;
      const visibleList = loadWorldEncounterCards();
      setCards(visibleList);
      if (!isEncounterCardVisibleToUser(card)) return;
      setBannerCard(card);
      if (hideTimer) clearTimeout(hideTimer);
      hideTimer = setTimeout(() => {
        setBannerCard(prev => (prev?.id === card.id ? null : prev));
      }, TOAST_AUTO_HIDE_MS);
    };

    const onCardsUpdated = () => {
      setCards(loadWorldEncounterCards());
    };

    const onActiveUserChanged = () => {
      const latest = loadWorldEncounterCards();
      setCards(latest);
      setBannerCard(prev => (prev && isEncounterCardVisibleToUser(prev) ? prev : null));
      setActiveCardId(prev => (prev && latest.some(c => c.id === prev) ? prev : (latest[0]?.id ?? null)));
    };

    const onOpenDrawer = (e: Event) => {
      const detail = (e as CustomEvent<{ cardId?: string }>).detail;
      const latest = loadWorldEncounterCards();
      setCards(latest);
      setBannerCard(null);
      const targetId = (detail?.cardId && latest.some(c => c.id === detail.cardId) ? detail.cardId : latest[0]?.id) ?? null;
      setActiveCardId(targetId);
      if (targetId) markWorldEncounterCardRead(targetId);
      setDrawerOpen(true);
    };

    window.addEventListener(WORLD_STORY_ENCOUNTER_EVENT, onEncounter);
    window.addEventListener(WORLD_STORY_CARDS_UPDATED_EVENT, onCardsUpdated);
    window.addEventListener(WORLD_STORY_OPEN_DRAWER_EVENT, onOpenDrawer);
    window.addEventListener(ACTIVE_USER_UPDATED_EVENT, onActiveUserChanged);
    window.addEventListener(CHAT_SCOPE_UPDATED_EVENT, onActiveUserChanged);

    return () => {
      if (hideTimer) clearTimeout(hideTimer);
      window.removeEventListener(WORLD_STORY_ENCOUNTER_EVENT, onEncounter);
      window.removeEventListener(WORLD_STORY_CARDS_UPDATED_EVENT, onCardsUpdated);
      window.removeEventListener(WORLD_STORY_OPEN_DRAWER_EVENT, onOpenDrawer);
      window.removeEventListener(ACTIVE_USER_UPDATED_EVENT, onActiveUserChanged);
      window.removeEventListener(CHAT_SCOPE_UPDATED_EVENT, onActiveUserChanged);
    };
  }, []);

  const activeCard = cards.find(c => c.id === activeCardId) ?? cards[0] ?? null;

  return (
    <>
      {/* 顶部非打断式轻通知条：pointer-events 仅作用于卡片本身，不遮挡聊天输入与操作 */}
      {bannerCard && !drawerOpen && (
        <div
          role="status"
          aria-live="polite"
          style={{
            position: "fixed",
            top: "calc(env(safe-area-inset-top, 0px) + 12px)",
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 9980,
            width: "min(360px, calc(100vw - 24px))",
            pointerEvents: "auto",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: 10,
              padding: "10px 12px",
              borderRadius: 14,
              background: "color-mix(in srgb, var(--c-surface-1, #ffffff) 94%, transparent)",
              backdropFilter: "blur(14px)",
              WebkitBackdropFilter: "blur(14px)",
              border: "1px solid var(--c-border, rgba(0,0,0,0.1))",
              boxShadow: "0 10px 28px rgba(0,0,0,0.16)",
              color: "var(--c-text-primary, #1f2937)",
              cursor: "pointer",
            }}
            onClick={() => {
              markWorldEncounterCardRead(bannerCard.id);
              setActiveCardId(bannerCard.id);
              setBannerCard(null);
              setDrawerOpen(true);
            }}
          >
            <span
              style={{
                width: 28,
                height: 28,
                borderRadius: 9,
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
                background: "color-mix(in srgb, var(--c-accent, #3b82f6) 15%, transparent)",
                color: "var(--c-accent, #3b82f6)",
              }}
            >
              <Sparkles size={15} />
            </span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 12.5, fontWeight: 700, lineHeight: 1.3 }}>
                世界偶遇 · {bannerCard.title}
              </div>
              <div
                style={{
                  fontSize: 11.5,
                  opacity: 0.78,
                  marginTop: 2,
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {bannerCard.placeName} · {bannerCard.actorNames.join(" / ")}
              </div>
            </div>
            <button
              type="button"
              aria-label="关闭偶遇通知"
              style={{
                border: "none",
                background: "transparent",
                color: "inherit",
                opacity: 0.6,
                padding: 2,
                cursor: "pointer",
              }}
              onClick={e => {
                e.stopPropagation();
                setBannerCard(null);
              }}
            >
              <X size={15} />
            </button>
          </div>
        </div>
      )}

      {/* 事件卡抽屉（按需展开） */}
      {drawerOpen && (
        <div
          className="modal-overlay modal-overlay-bottom"
          data-ui="modal"
          style={{ zIndex: 9990 }}
          onClick={() => setDrawerOpen(false)}
        >
          <div
            className="modal-sheet"
            data-ui="modal-sheet"
            style={{ maxHeight: "80vh", display: "flex", flexDirection: "column" }}
            onClick={e => e.stopPropagation()}
          >
            <div className="modal-header" data-ui="modal-header">
              <button
                type="button"
                className="modal-header-btn modal-header-btn-muted"
                onClick={() => {
                  markAllWorldEncounterCardsRead();
                  setCards(loadWorldEncounterCards());
                }}
                title="全部标为已读"
              >
                <CheckCheck size={17} />
              </button>
              <h3 className="modal-title">世界偶遇事件卡</h3>
              <button
                type="button"
                className="modal-header-btn modal-header-btn-muted"
                onClick={() => setDrawerOpen(false)}
                aria-label="关闭"
              >
                <X size={18} />
              </button>
            </div>

            <div className="modal-body" data-ui="modal-body" style={{ overflowY: "auto", display: "flex", flexDirection: "column", gap: 12 }}>
              {cards.length === 0 ? (
                <div className="ts-12 text-center py-8" style={{ color: "var(--c-text-muted)" }}>
                  <BookOpen size={24} style={{ margin: "0 auto 8px", opacity: 0.5 }} />
                  暂无世界偶遇记录。你或角色在同一地点停留、或到访营业中的固定 NPC 时，可能自然触发小插曲。
                </div>
              ) : (
                <>
                  {activeCard && (
                    <div
                      className="app-card p-3.5 flex flex-col gap-2"
                      style={{ background: "var(--c-surface-2)" }}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="ts-14 font-semibold" style={{ color: "var(--c-text-primary)" }}>
                          {activeCard.title}
                        </span>
                        <span className="ts-11" style={{ color: "var(--c-text-muted)" }}>
                          {formatTimeShort(activeCard.createdAt)}
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1.5 ts-11" style={{ color: "var(--c-text-secondary)" }}>
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full" style={{ background: "var(--c-surface-1)" }}>
                          <MapPin size={11} />
                          {activeCard.placeName}
                        </span>
                        <span className="px-2 py-0.5 rounded-full" style={{ background: "var(--c-surface-1)" }}>
                          {activeCard.actorNames.join(" · ")}
                        </span>
                      </div>
                      <p className="ts-13 leading-relaxed whitespace-pre-wrap" style={{ color: "var(--c-text-primary)", margin: 0 }}>
                        {activeCard.storyText}
                      </p>
                      {activeCard.appliedEffects.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 pt-1">
                          {activeCard.appliedEffects.map((effect, i) => (
                            <span
                              key={i}
                              className="ts-11 px-2 py-0.5 rounded-md"
                              style={{
                                background: "color-mix(in srgb, var(--c-accent, #3b82f6) 14%, transparent)",
                                color: "var(--c-accent, #3b82f6)",
                              }}
                            >
                              {effect}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {cards.length > 1 && (
                    <div className="flex flex-col gap-1.5">
                      <div className="ts-11 font-medium" style={{ color: "var(--c-text-muted)" }}>
                        近期记录（最多保留 30 条）
                      </div>
                      {cards.map(c => (
                        <button
                          key={c.id}
                          type="button"
                          className="text-left rounded-lg px-3 py-2 flex items-center justify-between gap-2 border"
                          style={{
                            background: c.id === activeCard?.id ? "var(--c-surface-2)" : "transparent",
                            borderColor: c.id === activeCard?.id ? "var(--c-accent)" : "var(--c-border)",
                          }}
                          onClick={() => {
                            markWorldEncounterCardRead(c.id);
                            setActiveCardId(c.id);
                            setCards(loadWorldEncounterCards());
                          }}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="ts-12 font-medium truncate" style={{ color: "var(--c-text-primary)" }}>
                              {!c.read && <span style={{ color: "var(--c-accent)", marginRight: 4 }}>●</span>}
                              {c.title}
                            </div>
                            <div className="ts-11 truncate" style={{ color: "var(--c-text-muted)" }}>
                              {c.placeName} · {c.actorNames.join(" / ")}
                            </div>
                          </div>
                          <span className="ts-10 shrink-0" style={{ color: "var(--c-text-muted)" }}>
                            {formatTimeShort(c.createdAt)}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
