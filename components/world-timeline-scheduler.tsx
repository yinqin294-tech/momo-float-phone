"use client";

import { useEffect } from "react";
import {
  ensureImmediateCoverageForEligibleCharacters,
  handleWorldForegroundResume,
  markWorldBackgroundPaused,
  rollWorldSchedulesTick,
  setWorldSchedulerRunning,
} from "@/lib/world-schedule-engine";
import { settleIntelCommissionsLazily } from "@/lib/intel-engine";
import { initWorldFinanceBridge } from "@/lib/world-finance-bridge";
import { initWorldIntelBridge, syncAllActiveOngoingEventsToIntel } from "@/lib/world-intel-bridge";
import { evaluateBlacklistMailReachoutTick } from "@/lib/mail-engine";
import { initWorldMailBridge } from "@/lib/world-mail-bridge";
import { initWorldShopBridge } from "@/lib/world-shop-bridge";
import { evaluateWorldEncountersTick } from "@/lib/world-story-encounter";
import {
  loadWorldScheduleSettings,
  WORLD_SCHEDULE_SETTINGS_UPDATED_EVENT,
} from "@/lib/world-schedule-settings";

const FOREGROUND_CHECK_INTERVAL_MS = 60_000;
const INITIAL_RESUME_DELAY_MS = 4_000;

/**
 * 世界层时间线前台调度器：
 * - 页面在前台可见时，每分钟检查一次已启用生活系统的角色时间线末端是否到达预取提前量；
 * - 页面切到后台或关闭时暂停实时滚动并记录活跃时间；
 * - 回到前台时若离线时长达到阈值，先由既有离线机制粗粒度补账，再无缝接回实时滚动。
 */
export function WorldTimelineScheduler() {
  useEffect(() => {
    if (typeof window === "undefined") return;

    let timer: ReturnType<typeof setInterval> | null = null;
    let bootTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;
    // 阶段 C & E：挂载世界事件总线 → 金融、购物、情报与邮箱双向联动订阅
    const disposeFinanceBridge = initWorldFinanceBridge();
    const disposeShopBridge = initWorldShopBridge();
    const disposeIntelBridge = initWorldIntelBridge();
    const disposeMailBridge = initWorldMailBridge();

    const clearTickTimer = () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    };

    const startForegroundLoop = () => {
      clearTickTimer();
      const settings = loadWorldScheduleSettings();
      if (!settings.enabled || document.visibilityState !== "visible") {
        setWorldSchedulerRunning(false);
        return;
      }
      setWorldSchedulerRunning(true);
      timer = setInterval(() => {
        if (disposed || document.visibilityState !== "visible") return;
        const latest = loadWorldScheduleSettings();
        if (!latest.enabled) return;
        try {
          syncAllActiveOngoingEventsToIntel();
          settleIntelCommissionsLazily();
        } catch {
          // ignore local intel sync error
        }
        void rollWorldSchedulesTick()
          .then(() => {
            if (!disposed && document.visibilityState === "visible") {
              return evaluateWorldEncountersTick();
            }
          })
          .then(() => {
            if (!disposed && document.visibilityState === "visible") {
              return evaluateBlacklistMailReachoutTick();
            }
          })
          .catch(err => {
            console.warn("[WorldTimelineScheduler] rolling tick error:", err);
          });
      }, FOREGROUND_CHECK_INTERVAL_MS);
    };

    const onVisibilityChange = () => {
      if (disposed) return;
      if (document.visibilityState === "hidden") {
        clearTickTimer();
        setWorldSchedulerRunning(false);
        markWorldBackgroundPaused();
      } else {
        // 回到前台立即同步执行零调用覆盖检查（消除跨午夜 00:07 等瞬时无覆盖空档）
        ensureImmediateCoverageForEligibleCharacters();
        startForegroundLoop();
        void handleWorldForegroundResume().catch(err => {
          console.warn("[WorldTimelineScheduler] foreground resume error:", err);
        });
      }
    };

    const onPageHide = () => {
      clearTickTimer();
      setWorldSchedulerRunning(false);
      markWorldBackgroundPaused();
    };

    const onSettingsUpdated = () => {
      if (disposed) return;
      startForegroundLoop();
    };

    // 首屏立刻做一次纯本地零调用覆盖补齐与情报同步（不阻塞渲染，确保 00:07 等跨午夜时刻立即可见）
    if (document.visibilityState === "visible") {
      ensureImmediateCoverageForEligibleCharacters();
      try {
        syncAllActiveOngoingEventsToIntel();
        settleIntelCommissionsLazily();
      } catch {
        // ignore
      }
    }

    // 启动稍作延迟，避免和首屏渲染、主题预热争抢主线程
    bootTimer = setTimeout(() => {
      if (disposed) return;
      if (document.visibilityState === "visible") {
        startForegroundLoop();
        void handleWorldForegroundResume().catch(err => {
          console.warn("[WorldTimelineScheduler] initial resume error:", err);
        });
      }
    }, INITIAL_RESUME_DELAY_MS);

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener(WORLD_SCHEDULE_SETTINGS_UPDATED_EVENT, onSettingsUpdated);

    return () => {
      disposed = true;
      disposeFinanceBridge();
      disposeShopBridge();
      disposeIntelBridge();
      disposeMailBridge();
      if (bootTimer) clearTimeout(bootTimer);
      clearTickTimer();
      setWorldSchedulerRunning(false);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener(WORLD_SCHEDULE_SETTINGS_UPDATED_EVENT, onSettingsUpdated);
    };
  }, []);

  return null;
}
