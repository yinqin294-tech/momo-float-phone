"use client";

import { useCallback, useEffect, useState } from "react";
import { VnSelect } from "./vn-select";
import { VnChapters } from "./vn-chapters";
import { VnPlayer } from "./vn-player";
import { hydrateVnStorage, isVnStorageHydrated, loadVnConfig, saveVnConfig } from "@/lib/vn-storage";

interface VnAppProps {
  onClose: () => void;
}

type VnView = "select" | "chapters" | "player";

export function VnApp({ onClose }: VnAppProps) {
  const [ready, setReady] = useState(() => isVnStorageHydrated());
  const [view, setView] = useState<VnView>("select");
  const [selectedCharacterId, setSelectedCharacterId] = useState<string | null>(null);
  const [activeChapterIndex, setActiveChapterIndex] = useState<number>(0);
  const [vnTheme, setVnThemeState] = useState(() => loadVnConfig("theme") || "default");

  useEffect(() => {
    if (ready) return;
    let cancelled = false;
    void hydrateVnStorage().then(() => {
      if (cancelled) return;
      const storedTheme = loadVnConfig("theme");
      if (storedTheme) setVnThemeState(storedTheme);
      setReady(true);
    });
    return () => { cancelled = true; };
  }, [ready]);

  const setVnTheme = useCallback((t: string) => {
    setVnThemeState(t);
    saveVnConfig("theme", t);
  }, []);

  const handleCharacterSelect = useCallback((characterId: string) => {
    setSelectedCharacterId(characterId);
    setView("chapters");
  }, []);

  const handleChapterSelect = useCallback((chapterIndex: number) => {
    setActiveChapterIndex(chapterIndex);
    setView("player");
  }, []);

  const handleChapterEnd = useCallback(() => {
    setView("chapters");
  }, []);

  const handleBackFromChapters = useCallback(() => {
    setSelectedCharacterId(null);
    setView("select");
  }, []);

  const handleBackFromPlayer = useCallback(() => {
    setView("chapters");
  }, []);

  const handleOpenAssets = useCallback(() => {
    window.dispatchEvent(new CustomEvent("open-app", { detail: { appId: "resources", resourcePage: "vn_assets" } }));
  }, []);

  if (!ready) {
    return (
      <div
        className="absolute inset-0 flex items-center justify-center text-sm"
        style={{ background: "var(--vn-bg, #08060e)", color: "var(--vn-ui-text, rgba(255,255,255,0.65))" }}
      >
        正在加载漫卷数据…
      </div>
    );
  }

  if (view === "select") {
    return (
      <VnSelect
        onClose={onClose}
        onSelect={handleCharacterSelect}
        vnTheme={vnTheme}
        onThemeChange={setVnTheme}
        onOpenAssets={handleOpenAssets}
      />
    );
  }

  if (view === "chapters" && selectedCharacterId) {
    return (
      <VnChapters
        characterId={selectedCharacterId}
        onClose={handleBackFromChapters}
        onSelect={handleChapterSelect}
        vnTheme={vnTheme}
      />
    );
  }

  if (view === "player" && selectedCharacterId) {
    return (
      <VnPlayer
        characterId={selectedCharacterId}
        chapterIndex={activeChapterIndex}
        onClose={handleBackFromPlayer}
        onChapterEnd={handleChapterEnd}
        vnTheme={vnTheme}
      />
    );
  }

  return null;
}
