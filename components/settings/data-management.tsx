"use client";

import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  Activity,
  AlertTriangle,
  Archive,
  Brain,
  ChevronDown,
  ChevronUp,
  Copy,
  Database,
  Download,
  Globe,
  HardDrive,
  Landmark,
  Loader2,
  MessageCircle,
  Minimize2,
  Palette,
  RotateCcw,
  Share2,
  ShieldCheck,
  Settings2,
  ShoppingBag,
  Smartphone,
  Sparkles,
  Store,
  Trash2,
  Upload,
  UserRound,
  UsersRound,
  type LucideIcon,
} from "lucide-react";
import { ImageBackupPanel } from "./image-backup-panel";
import { DEFAULT_IMAGE_SELECTION, type ImageBackupSelection } from "@/lib/image-backup";
import { DATA_MODULES, getLightModuleIds } from "@/lib/data-management/modules";
import { BINDING_ACCENTS, CONTENT_APP_ACCENTS } from "@/lib/ui-accent-colors";
import { Select, Toggle } from "@/components/ui/form";
import { ConfirmDialog } from "@/components/ui/modal";
import { CloudUpload } from "lucide-react";
import {
  DEFAULT_CLOUD_BACKUP_CONFIG,
  isCloudBackupConfigured,
  loadCloudBackupConfig,
  saveCloudBackupConfig,
  type CloudBackupConfig,
} from "@/lib/cloud-backup/config";
import { getRuntimePwaDisplayMode } from "@/lib/pwa-display-mode";
import { listCloudBackups, loadCloudBackupState, restoreFromCloudManifest, runCloudBackup, type CloudBackupListItem, type CloudBackupState } from "@/lib/cloud-backup/engine";
import { CloudDownload } from "lucide-react";
import {
  clearModules,
  createBackupBlob,
  downloadBackupBlob,
  formatBytes,
  importBackupBlob,
  inspectData,
  readBackupManifest,
} from "@/lib/data-management/backup";
import {
  cleanupOrphanThemeAssets,
  DEFAULT_MEDIA_MAINTENANCE_CONFIG,
  formatMediaMaintenanceResult,
  loadMediaMaintenanceConfig,
  loadMediaMaintenanceState,
  runMediaMaintenance,
  saveMediaMaintenanceConfig,
  type MediaMaintenanceConfig,
  type MediaMaintenanceState,
} from "@/lib/media-maintenance";
import {
  clearStorageCategory,
  scanStorageSpace,
  type StorageCategoryId,
  type StorageCategoryStat,
  type StorageClearOptions,
} from "@/lib/storage-space";
import {
  formatStorageOptimizeResult,
  loadStorageOptimizeState,
  runLosslessStorageOptimization,
  type StorageOptimizeProgress,
  type StorageOptimizeState,
} from "@/lib/storage-optimizer";
import { isAndroidBrowser, isIOSBrowser } from "@/lib/download-utils";
import { isLowMemoryProtectionEnabled, loadChatAppSettings, saveChatAppSettings } from "@/lib/chat-storage";
import {
  clearCrashBlackbox,
  formatCrashBlackboxReport,
  readCrashBlackboxSnapshot,
  type CrashBlackboxSnapshot,
} from "@/lib/crash-blackbox";
import type { BackupManifest, DataModuleId, DataSnapshot, ImportResult, ModuleStats } from "@/lib/data-management/types";

type PendingImport = {
  file: File;
  manifest: BackupManifest;
};

type PendingExport = {
  blob: Blob;
  manifest: BackupManifest;
};

type PendingCloudRestore = {
  item: CloudBackupListItem;
};


type ConfirmRequest =
  | { type: "export"; moduleIds: DataModuleId[]; labels: string; images?: ImageBackupSelection }
  | { type: "import"; moduleIds: DataModuleId[]; labels: string; overwrite: boolean }
  | { type: "clear"; moduleIds: DataModuleId[]; labels: string }
  | { type: "media-maintenance" }
  | { type: "orphan-theme" }
  | { type: "lossless-optimize" };

type DataManagementProps = {
  onNotice?: (message: string) => void;
};

const ALL_MODULE_IDS = DATA_MODULES.map((module) => module.id);

const MODULE_ICONS: Record<DataModuleId, LucideIcon> = {
  chat: MessageCircle,
  settings: Settings2,
  characters: UserRound,
  desktop: Palette,
  memory: Brain,
  social: UsersRound,
  favorites: Archive,
  finance: Landmark,
  shopping: ShoppingBag,
  world_intel: Globe,
  apps: Smartphone,
  resource_hub: Store,
  creative: Sparkles,
  cache: Archive,
};

const MODULE_ACCENTS: Record<DataModuleId, string> = {
  chat: CONTENT_APP_ACCENTS.chat,
  settings: BINDING_ACCENTS.api,
  characters: BINDING_ACCENTS.preset,
  desktop: BINDING_ACCENTS.voice,
  memory: BINDING_ACCENTS.memory,
  social: CONTENT_APP_ACCENTS.moments,
  favorites: CONTENT_APP_ACCENTS.chat,
  finance: "#D97706",
  shopping: CONTENT_APP_ACCENTS.shopping,
  world_intel: "#0D9488",
  apps: CONTENT_APP_ACCENTS.calendar,
  resource_hub: CONTENT_APP_ACCENTS.forum,
  creative: CONTENT_APP_ACCENTS.story,
  cache: BINDING_ACCENTS.regex,
};

const iconStyle = (color: string): CSSProperties => ({
  "--icon-color": color,
} as CSSProperties);

function DataSettingsIcon({ icon: Icon, color }: { icon: LucideIcon; color: string }) {
  return (
    <span className="card-icon" style={iconStyle(color)}>
      <Icon size={22} strokeWidth={1.75} />
    </span>
  );
}

function DataSectionTitle({ children }: { children: string }) {
  return (
    <div className="flex justify-between items-center gap-3">
      <p className="settings-menu-section-title">{children}</p>
    </div>
  );
}

type ModuleChipItem = {
  id: DataModuleId;
  label: string;
  meta?: string;
};

function ModuleChipSelector({
  items,
  selectedIds,
  onChange,
  ariaLabel,
}: {
  items: ModuleChipItem[];
  selectedIds: DataModuleId[];
  onChange: (ids: DataModuleId[]) => void;
  ariaLabel: string;
}) {
  return (
    <div className="data-module-chip-grid" role="group" aria-label={ariaLabel}>
      {items.map((item) => {
        const selected = selectedIds.includes(item.id);
        const Icon = MODULE_ICONS[item.id];
        return (
          <button
            key={item.id}
            type="button"
            className="data-module-chip"
            aria-pressed={selected}
            style={iconStyle(MODULE_ACCENTS[item.id])}
            {...(selected ? { "data-selected": "" } : {})}
            onClick={() => {
              if (selected) onChange(selectedIds.filter((id) => id !== item.id));
              else onChange([...selectedIds, item.id]);
            }}
          >
            <span className="data-chip-mark" aria-hidden="true">
              <Icon size={13} strokeWidth={2} />
            </span>
            <span className="data-chip-main">
              <span className="data-chip-label">{item.label}</span>
              {item.meta && <span className="data-chip-meta">{item.meta}</span>}
            </span>
          </button>
        );
      })}
    </div>
  );
}

const BREAKDOWN_PREVIEW_LIMIT = 8;

function ModulePieChart({ modules, totalBytes }: { modules: ModuleStats[]; totalBytes: number }) {
  const [expandedModuleId, setExpandedModuleId] = useState<DataModuleId | null>(null);
  const [showAllDetails, setShowAllDetails] = useState(false);

  const radius = 44;
  const circumference = 2 * Math.PI * radius;
  const visibleModules = modules.filter((module) => module.bytes > 0);
  const expandedModule = useMemo(
    () => (expandedModuleId ? modules.find((module) => module.moduleId === expandedModuleId) ?? null : null),
    [expandedModuleId, modules],
  );
  const expandedDetails = useMemo(
    () => (expandedModule?.details ?? []).filter((detail) => detail.bytes > 0 || detail.records > 0),
    [expandedModule],
  );
  const displayedDetails = showAllDetails
    ? expandedDetails
    : expandedDetails.slice(0, BREAKDOWN_PREVIEW_LIMIT);

  const handleToggleModule = (moduleId: DataModuleId) => {
    setShowAllDetails(false);
    setExpandedModuleId((prev) => (prev === moduleId ? null : moduleId));
  };

  let offset = 0;

  return (
    <div className="data-pie-wrap" aria-label="模块数据占比与占用透视">
      <div className="data-pie-panel">
        <div className="data-pie-chart">
          <svg viewBox="0 0 120 120" role="img" aria-label="模块占比饼图">
            <circle className="data-pie-track" cx="60" cy="60" r={radius} />
            {visibleModules.length > 0 ? visibleModules.map((module) => {
              const length = totalBytes > 0 ? (module.bytes / totalBytes) * circumference : 0;
              const gap = visibleModules.length > 1 ? Math.min(1.2, length * 0.2) : 0;
              const dash = Math.max(0, length - gap);
              const isActive = expandedModuleId === module.moduleId;
              const isDimmed = expandedModuleId !== null && !isActive;
              const segment = (
                <circle
                  key={module.moduleId}
                  className="data-pie-segment"
                  cx="60"
                  cy="60"
                  r={radius}
                  stroke={MODULE_ACCENTS[module.moduleId]}
                  strokeDasharray={`${dash} ${circumference - dash}`}
                  strokeDashoffset={-offset}
                  style={{
                    cursor: "pointer",
                    opacity: isDimmed ? 0.34 : 1,
                    strokeWidth: isActive ? 19 : 16,
                    transition: "opacity 160ms ease, stroke-width 160ms ease",
                  }}
                  onClick={() => handleToggleModule(module.moduleId)}
                />
              );
              offset += length;
              return segment;
            }) : null}
          </svg>
          <div className="data-pie-center">
            <span>{formatBytes(expandedModule ? expandedModule.bytes : totalBytes)}</span>
            <small>{expandedModule ? `占比 ${expandedModule.percent}%` : "总量"}</small>
          </div>
        </div>
        <div className="data-pie-legend-col">
          <p className="data-pie-hint">点击任意模块可展开查看具体占用明细</p>
          <div className="data-pie-legend">
            {modules.map((module) => {
              const isExpanded = expandedModuleId === module.moduleId;
              const topDetail = module.details?.find((detail) => detail.bytes > 0 || detail.records > 0);
              const nonEmptyCount = module.details?.filter((detail) => detail.bytes > 0 || detail.records > 0).length ?? 0;
              return (
                <button
                  key={module.moduleId}
                  type="button"
                  className="data-pie-legend-item"
                  aria-expanded={isExpanded}
                  style={iconStyle(MODULE_ACCENTS[module.moduleId])}
                  {...(isExpanded ? { "data-expanded": "" } : {})}
                  onClick={() => handleToggleModule(module.moduleId)}
                >
                  <span className="data-pie-dot" style={{ background: MODULE_ACCENTS[module.moduleId] }} />
                  <span className="data-pie-head">
                    <span className="data-pie-name">{module.label}</span>
                    <span className="data-pie-chevron" aria-hidden="true">
                      {isExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                    </span>
                  </span>
                  <span className="data-pie-value">{module.percent}% · {formatBytes(module.bytes)}</span>
                  {topDetail && (
                    <span className="data-pie-detail">
                      {topDetail.label} {formatBytes(topDetail.bytes)}
                      {nonEmptyCount > 1 ? ` · 共${nonEmptyCount}项` : ""}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {expandedModule && (
        <div
          className="data-pie-breakdown"
          role="region"
          aria-label={`${expandedModule.label}占用透视明细`}
          style={iconStyle(MODULE_ACCENTS[expandedModule.moduleId])}
        >
          <div className="data-pie-breakdown-head">
            <div className="data-pie-breakdown-title">
              <span className="data-pie-dot" style={{ background: MODULE_ACCENTS[expandedModule.moduleId] }} />
              <strong>{expandedModule.label}</strong>
              <span className="data-pie-breakdown-total">
                {formatBytes(expandedModule.bytes)} · 占总存储 {expandedModule.percent}% · {expandedModule.records} 条
              </span>
            </div>
            <button
              type="button"
              className="data-pie-breakdown-close"
              onClick={() => setExpandedModuleId(null)}
            >
              收起 <ChevronUp size={13} />
            </button>
          </div>
          {displayedDetails.length === 0 ? (
            <p className="data-pie-breakdown-empty">该模块当前暂无本地占用数据。</p>
          ) : (
            <ul className="data-pie-breakdown-list">
              {displayedDetails.map((detail) => {
                const share = expandedModule.bytes > 0
                  ? Math.min(100, Math.round((detail.bytes / expandedModule.bytes) * 100))
                  : 0;
                const barWidth = detail.bytes > 0 ? Math.max(2, share) : 0;
                return (
                  <li key={detail.id} className="data-pie-breakdown-row">
                    <div className="data-pie-breakdown-row-top">
                      <span className="data-pie-breakdown-label">{detail.label}</span>
                      <span className="data-pie-breakdown-metric">
                        <strong>{formatBytes(detail.bytes)}</strong>
                        <small>
                          {share}%{detail.records > 0 ? ` · ${detail.records} 项` : ""}
                        </small>
                      </span>
                    </div>
                    <div className="data-pie-breakdown-track" aria-hidden="true">
                      <div
                        className="data-pie-breakdown-fill"
                        style={{
                          width: `${barWidth}%`,
                          background: MODULE_ACCENTS[expandedModule.moduleId],
                        }}
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          {expandedDetails.length > BREAKDOWN_PREVIEW_LIMIT && (
            <button
              type="button"
              className="data-pie-breakdown-more"
              onClick={() => setShowAllDetails((prev) => !prev)}
            >
              {showAllDetails
                ? "收起部分细项"
                : `展开全部 ${expandedDetails.length} 项（还有 ${expandedDetails.length - BREAKDOWN_PREVIEW_LIMIT} 项）`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function moduleLabel(id: DataModuleId): string {
  return DATA_MODULES.find((module) => module.id === id)?.label ?? id;
}

function formatTime(value?: string): string {
  if (!value) return "无记录";
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(value));
  } catch {
    return value;
  }
}

type RestartNotice = {
  title: string;
  summary: string;
};

/**
 * 导入 / 云端恢复 / 清理之后必须彻底重启应用。
 *
 * kv 层（lib/kv-db.ts）是「IndexedDB + 同步内存缓存」：启动时把整张 kv 表读进内存，
 * 之后所有读都只走内存。导入是直接写 IndexedDB 的，不会回灌这份内存缓存，所以留在
 * 当前页面不仅看到的还是旧数据，接下来任何一次写入都会用内存里的旧值把刚恢复的数据
 * 覆盖掉。以前只用一条 2.2 秒的 toast 提示「请刷新」，用户基本看不到，改成弹窗。
 */
function buildRestartMessage(summary: string): string {
  const standalone = typeof window !== "undefined" && getRuntimePwaDisplayMode() !== "browser";
  const howTo = standalone
    ? "请彻底关闭应用（从系统后台任务列表里划掉），然后重新打开。"
    : "请彻底重启应用：点下方按钮，或手动关掉页面重新进入。";
  return `${summary}\n\n数据已经写进本机，但当前页面还在用重启前的旧缓存运行。${howTo}\n\n在重启之前继续使用，可能让旧缓存把刚导入的数据重新覆盖掉。`;
}

export function DataManagement({ onNotice }: DataManagementProps) {
  const [snapshot, setSnapshot] = useState<DataSnapshot | null>(null);
  const [lowMemoryProtection, setLowMemoryProtection] = useState<boolean>(() => isLowMemoryProtectionEnabled());
  const chatModuleBytes = useMemo(
    () => snapshot?.modules.find((m) => m.moduleId === "chat")?.bytes ?? 0,
    [snapshot],
  );
  const handleToggleLowMemoryProtection = (enabled: boolean) => {
    setLowMemoryProtection(enabled);
    const current = loadChatAppSettings();
    saveChatAppSettings({ ...current, lowMemoryProtectionEnabled: enabled });
    onNotice?.(enabled ? "已开启聊天低内存保护模式（防 iOS 闪退）" : "已关闭聊天低内存保护模式");
  };
  const [blackbox, setBlackbox] = useState<CrashBlackboxSnapshot | null>(null);
  const [blackboxOpen, setBlackboxOpen] = useState(false);
  useEffect(() => {
    const snap = readCrashBlackboxSnapshot();
    setBlackbox(snap);
    if (snap.abnormalPrevExit) setBlackboxOpen(true);
  }, []);
  const handleRefreshBlackbox = () => {
    setBlackbox(readCrashBlackboxSnapshot());
  };
  const handleCopyBlackbox = async () => {
    const report = formatCrashBlackboxReport(readCrashBlackboxSnapshot());
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(report);
        onNotice?.("已复制崩溃黑匣子报告");
        return;
      }
    } catch {
      // iOS WebView/Safari 剪贴板权限受限时走 textarea 兜底
    }
    try {
      const textarea = document.createElement("textarea");
      textarea.value = report;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand("copy");
      document.body.removeChild(textarea);
      onNotice?.("已复制崩溃黑匣子报告");
    } catch {
      onNotice?.("复制失败，请手动截屏记录");
    }
  };
  const handleClearBlackbox = () => {
    setBlackbox(clearCrashBlackbox());
    onNotice?.("已清空崩溃黑匣子记录");
  };
  const [selectedExportModules, setSelectedExportModules] = useState<DataModuleId[]>(ALL_MODULE_IDS);
  const [imageSelection, setImageSelection] = useState<ImageBackupSelection>(DEFAULT_IMAGE_SELECTION);
  const [attachImages, setAttachImages] = useState(false);
  const [selectedImportModules, setSelectedImportModules] = useState<DataModuleId[]>([]);
  const [selectedClearModules, setSelectedClearModules] = useState<DataModuleId[]>([]);
  const [pendingImport, setPendingImport] = useState<PendingImport | null>(null);
  const [pendingExport, setPendingExport] = useState<PendingExport | null>(null);
  const [exportSaving, setExportSaving] = useState(false);
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest | null>(null);
  const [restartNotice, setRestartNotice] = useState<RestartNotice | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [persisted, setPersisted] = useState<boolean | null>(null);
  const [persistSupported, setPersistSupported] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [cloudConfig, setCloudConfig] = useState<CloudBackupConfig>(DEFAULT_CLOUD_BACKUP_CONFIG);
  const [cloudBackingUp, setCloudBackingUp] = useState(false);
  const [cloudProgress, setCloudProgress] = useState<{ percent: number; detail: string } | null>(null);
  const [cloudState, setCloudState] = useState<CloudBackupState>({});
  const [showRestore, setShowRestore] = useState(false);
  const [restoreLoading, setRestoreLoading] = useState(false);
  const [restoreList, setRestoreList] = useState<CloudBackupListItem[]>([]);
  const [restorePending, setRestorePending] = useState<PendingCloudRestore | null>(null);
  const [mediaConfig, setMediaConfig] = useState<MediaMaintenanceConfig>(DEFAULT_MEDIA_MAINTENANCE_CONFIG);
  const [mediaState, setMediaState] = useState<MediaMaintenanceState>({});
  const [optimizeState, setOptimizeState] = useState<StorageOptimizeState>({});
  const [optimizeProgress, setOptimizeProgress] = useState<StorageOptimizeProgress | null>(null);
  const [spaceStats, setSpaceStats] = useState<StorageCategoryStat[] | null>(null);
  const [spaceScanning, setSpaceScanning] = useState(false);
  const [spaceScanDetail, setSpaceScanDetail] = useState<string | null>(null);
  const [spaceClearPending, setSpaceClearPending] = useState<StorageCategoryStat | null>(null);
  const [spaceClearRange, setSpaceClearRange] = useState<number>(30);
  const [spaceClearSubKeys, setSpaceClearSubKeys] = useState<string[]>([]);
  const [showEmptySpaceItems, setShowEmptySpaceItems] = useState(false);

  useEffect(() => {
    setCloudConfig(loadCloudBackupConfig());
    setCloudState(loadCloudBackupState());
  }, []);

  useEffect(() => {
    setMediaConfig(loadMediaMaintenanceConfig());
    setMediaState(loadMediaMaintenanceState());
    setOptimizeState(loadStorageOptimizeState());
    const handleUpdate = () => setMediaState(loadMediaMaintenanceState());
    window.addEventListener("media-maintenance-updated", handleUpdate);
    return () => window.removeEventListener("media-maintenance-updated", handleUpdate);
  }, []);

  const runBackupNow = async () => {
    if (cloudBackingUp) return;
    setCloudBackingUp(true);
    try {
      saveCloudBackupConfig(cloudConfig);
      // Cloud uploads are chunked → large media is fine; always back up in full (incl. images).
      const result = await runCloudBackup(cloudConfig, { force: true, excludeMedia: false, onProgress: setCloudProgress });
      setCloudState(loadCloudBackupState());
      if (result.status === "anomaly") {
        onNotice?.("数据明显变小，已存为待复核备份并保留之前的备份。");
      } else if (result.status === "skipped") {
        onNotice?.("数据没有变化，已跳过本次备份。");
      } else {
        onNotice?.(`已备份：上传 ${result.uploadedModules} 个模块，${formatBytes(result.totalBytes)}。`);
      }
    } catch (error) {
      onNotice?.(error instanceof Error ? error.message : "备份失败。");
      setCloudState(loadCloudBackupState());
    } finally {
      setCloudBackingUp(false);
      setCloudProgress(null);
    }
  };

  const openRestore = async () => {
    const next = !showRestore;
    setShowRestore(next);
    if (!next) return;
    setRestoreLoading(true);
    try {
      saveCloudBackupConfig(cloudConfig);
      setRestoreList(await listCloudBackups(cloudConfig));
    } catch (error) {
      onNotice?.(error instanceof Error ? error.message : "读取云端备份列表失败。");
      setRestoreList([]);
    } finally {
      setRestoreLoading(false);
    }
  };

  const confirmRestore = (pending: PendingCloudRestore) => runAction("恢复中", async () => {
    try {
      // Cloud restore is a recovery path: "merge" keeps extra local records, but
      // same-ID conflicts should still prefer the backup so partial/empty local
      // shells cannot block a complete cloud backup from coming back.
      const result = await restoreFromCloudManifest(cloudConfig, pending.item.name, { overwrite: true, onProgress: setCloudProgress });
      setRestorePending(null);
      setShowRestore(false);
      if (result.errors.length > 0) {
        console.warn("[DataManagement] cloud restore errors:", result.errors);
      }
      const restoredCount = result.added + result.overwritten;
      if (restoredCount === 0 && result.errors.length > 0) {
        throw new Error(`云端恢复失败：${result.errors[0]}`);
      }
      const errorNote = result.errors.length > 0 ? `，${result.errors.length} 项出错` : "";
      const errorDetails = result.errors.length > 0
        ? `\n错误详情：${result.errors.slice(0, 3).join("；")}`
        : "";
      setRestartNotice({
        title: result.errors.length > 0 ? "恢复部分完成，请彻底重启应用" : "恢复完成，请彻底重启应用",
        summary: `已从云端恢复：新增 ${result.added}，覆盖 ${result.overwritten}，跳过 ${result.skipped}${errorNote}。${errorDetails}`,
      });
    } finally {
      setCloudProgress(null);
    }
  });

  const updateCloud = (patch: Partial<CloudBackupConfig>) => {
    setCloudConfig((prev) => {
      const next = { ...prev, ...patch };
      saveCloudBackupConfig(next);
      return next;
    });
  };

  const updateMediaMaintenance = (enabled: boolean) => {
    const next = saveMediaMaintenanceConfig({ enabled });
    setMediaConfig(next);
  };

  const moduleChipItems = useMemo<ModuleChipItem[]>(
    () => DATA_MODULES.map((module) => ({ id: module.id, label: module.label })),
    [],
  );
  const pendingImportItems = useMemo<ModuleChipItem[]>(
    () => pendingImport?.manifest.modules.map((module) => ({
      id: module.id,
      label: module.label,
      meta: `${module.records} 项 · ${formatBytes(module.bytes)}`,
    })) ?? [],
    [pendingImport],
  );
  const reloadStats = async () => {
    const nextSnapshot = await inspectData();
    setSnapshot(nextSnapshot);
    setPersisted(nextSnapshot.storage?.persisted ?? null);
  };

  useEffect(() => {
    setPersistSupported(typeof navigator !== "undefined" && Boolean(navigator.storage?.persist));
    void reloadStats().catch((error) => {
      onNotice?.("读取数据统计失败。");
      console.warn("[DataManagement] inspect failed:", error);
    });
  }, [onNotice]);

  const runAction = async (label: string, action: () => Promise<string | void>) => {
    setBusy(label);
    try {
      const message = await action();
      if (message) onNotice?.(message);
      await reloadStats();
    } catch (error) {
      onNotice?.(error instanceof Error ? error.message : "操作失败，请稍后再试。");
      console.warn("[DataManagement] action failed:", error);
    } finally {
      setBusy(null);
    }
  };

  const handleExport = (moduleIds: DataModuleId[]) => {
    if (moduleIds.length === 0) {
      onNotice?.("请选择要导出的模块。");
      return;
    }
    const labels = moduleIds.map(moduleLabel).join("、");
    if (attachImages && !imageSelection.modules.length) { onNotice?.("请至少选择一个图片专项模块。"); return; }
    setConfirmRequest({ type: "export", moduleIds, labels, images:attachImages ? imageSelection : undefined });
  };

  const executeExport = (moduleIds: DataModuleId[], images?: ImageBackupSelection) => runAction("导出中", async () => {
    // 本地文件带上云服务连接信息：恢复后云备份直接是通的，不用再走一遍部署
    const { blob, manifest, warnings } = await createBackupBlob(moduleIds, {
      excludeMedia: cloudConfig.excludeMedia,
      separateContentImages: true,
      imagePackage: images,
      includeCloudCredentials: true,
    });
    const note = manifest.imagePackage ? "（含所选图片专项，常驻资源完整）" : "（内容图片另存，常驻资源完整）";
    // 导出侧不静默：数据库打不开 / 关键模块 0 记录必须当面告知，
    // 否则用户会带着一个"看起来成功、实际缺整库"的备份走（用户实报踩坑）
    const warnNote = warnings.length > 0 ? `⚠️ ${warnings.join("；")}` : "";
    if (isIOSBrowser() || isAndroidBrowser()) {
      setPendingExport({ blob, manifest });
      return `备份文件已生成：${manifest.modules.length} 个模块，${formatBytes(manifest.totalBytes)}${note}。请点“保存备份文件”。${warnNote}`;
    }
    await downloadBackupBlob(blob, manifest, { disableNativeShare: true });
    return `已导出 ${manifest.modules.length} 个模块，${formatBytes(manifest.totalBytes)}${note}。${warnNote}`;
  });

  const savePendingExport = async () => {
    if (!pendingExport || exportSaving) return;
    setExportSaving(true);
    try {
      const useNativeShare = isIOSBrowser();
      await downloadBackupBlob(pendingExport.blob, pendingExport.manifest, useNativeShare ? { nativeShareOnly: true } : { disableNativeShare: true });
      setPendingExport(null);
      onNotice?.(useNativeShare ? "已打开系统分享，请选择“存储到文件”。" : "已开始下载备份文件。");
    } catch (error) {
      onNotice?.(error instanceof Error ? error.message : "无法打开系统分享，请稍后再试。");
    } finally {
      setExportSaving(false);
    }
  };

  const handleFileSelected = async (file: File | undefined) => {
    if (!file) return;
    await runAction("读取备份", async () => {
      const manifest = await readBackupManifest(file);
      setPendingImport({ file, manifest });
      setSelectedImportModules(manifest.modules.map((module) => module.id));
      return `已读取备份：${manifest.modules.map((module) => module.label).join("、")}`;
    });
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleImport = (overwrite = false) => {
    if (!pendingImport) {
      onNotice?.("请先选择备份文件。");
      return;
    }
    if (selectedImportModules.length === 0) {
      onNotice?.("请选择要导入的模块。");
      return;
    }
    const labels = selectedImportModules.map(moduleLabel).join("、");
    setConfirmRequest({ type: "import", moduleIds: selectedImportModules, labels, overwrite });
  };

  const executeImport = (moduleIds: DataModuleId[], overwrite = false) => runAction("导入中", async () => {
    if (!pendingImport) return "请先选择备份文件。";
    const result: ImportResult = await importBackupBlob(pendingImport.file, moduleIds, { overwrite });
    const importedCount = result.added + result.overwritten;
    if (importedCount === 0 && result.errors.length > 0) {
      throw new Error(`导入失败：${result.errors[0]}`);
    }
    setPendingImport(null);
    const summary = `导入完成：新增 ${result.added}，跳过 ${result.skipped}，覆盖 ${result.overwritten}${result.images ? `；已补回 ${result.images.restored} 张图片，${result.images.pending} 张待匹配` : ""}`;
    const errorNote = result.errors.length > 0
      ? `，错误 ${result.errors.length} 个${result.errors[0] ? `\n首个错误：${result.errors[0]}` : ""}`
      : "";
    setRestartNotice({ title: "导入完成，请彻底重启应用", summary: `${summary}${errorNote}。` });
  });

  const handlePersist = () => runAction("申请保护", async () => {
    if (!navigator.storage?.persist) return "当前浏览器不支持持久化存储申请。";
    const ok = await navigator.storage.persist();
    setPersisted(ok);
    return ok ? "已开启浏览器持久化保护。" : "浏览器未授予持久化保护，可继续使用文件备份。";
  });

  const handlePersistToggle = (next: boolean) => {
    if (next) {
      void handlePersist();
      return;
    }
    void runAction("更新保护", async () => "浏览器不允许网页主动关闭持久化保护，请在浏览器的网站设置中撤销或清除站点数据。");
  };

  const handleClearSelected = () => {
    if (selectedClearModules.length === 0) {
      onNotice?.("请选择要清理的模块。");
      return;
    }
    const labels = selectedClearModules.map(moduleLabel).join("、");
    setConfirmRequest({ type: "clear", moduleIds: selectedClearModules, labels });
  };

  const executeClearSelected = (moduleIds: DataModuleId[]) => runAction("清理中", async () => {
    const result = await clearModules(moduleIds);
    setSelectedClearModules([]);
    const errorNote = result.errors.length > 0 ? `，另有 ${result.errors.length} 个错误` : "";
    setRestartNotice({ title: "清理完成，请彻底重启应用", summary: `已清理 ${result.removed} 项${errorNote}。` });
  });

  const executeMediaMaintenance = () => runAction("媒体清理中", async () => {
    const result = await runMediaMaintenance({ force: true });
    setMediaState(loadMediaMaintenanceState());
    return formatMediaMaintenanceResult(result);
  });

  const rescanStorageSpace = async (silent = false) => {
    if (spaceScanning) return;
    setSpaceScanning(true);
    if (!silent) setSpaceStats(null);
    try {
      const stats = await scanStorageSpace((detail) => setSpaceScanDetail(detail));
      setSpaceStats(stats);
    } catch (error) {
      onNotice?.(error instanceof Error ? error.message : "扫描存储占用失败。");
    } finally {
      setSpaceScanning(false);
      setSpaceScanDetail(null);
    }
  };

  const executeStorageClear = (
    categoryId: StorageCategoryId,
    label: string,
    options: StorageClearOptions = {},
  ) => runAction("空间清理中", async () => {
    const result = await clearStorageCategory(categoryId, options);
    // 清理完成后自动重扫并刷新顶部模块占比，让列表反映真实占用
    void rescanStorageSpace(true);
    void inspectData().then(setSnapshot).catch(() => undefined);
    return `已清理「${label}」${result.cleared} 项，释放约 ${formatBytes(result.freedBytes)}。`;
  });

  const executeOrphanThemeCleanup = () => runAction("孤儿素材清理中", async () => {
    const result = await cleanupOrphanThemeAssets();
    setMediaState(loadMediaMaintenanceState());
    if (result.deletedAssets === 0) return "没有发现确定无引用的主题素材。";
    return `已删除 ${result.deletedAssets} 个未引用主题素材，预计释放 ${formatBytes(result.freedBytes)}。`;
  });

  const executeLosslessOptimize = () => runAction("数据瘦身中", async () => {
    try {
      const result = await runLosslessStorageOptimization((progress) => setOptimizeProgress(progress));
      setOptimizeState(loadStorageOptimizeState());
      void inspectData().then(setSnapshot).catch(() => undefined);
      if (spaceStats) void rescanStorageSpace(true);
      return formatStorageOptimizeResult(result);
    } finally {
      setOptimizeProgress(null);
    }
  });

  const handleConfirmRequest = () => {
    if (!confirmRequest) return;
    const request = confirmRequest;
    setConfirmRequest(null);
    if (request.type === "export") {
      void executeExport(request.moduleIds, request.images);
      return;
    }
    if (request.type === "import") {
      void executeImport(request.moduleIds, request.overwrite);
      return;
    }
    if (request.type === "media-maintenance") {
      void executeMediaMaintenance();
      return;
    }
    if (request.type === "orphan-theme") {
      void executeOrphanThemeCleanup();
      return;
    }
    if (request.type === "lossless-optimize") {
      void executeLosslessOptimize();
      return;
    }
    void executeClearSelected(request.moduleIds);
  };

  return (
    <div className="page-menu data-management-menu" style={{ padding: 0 }}>
      <div className="data-section">
        <DataSectionTitle>Module Breakdown</DataSectionTitle>
        <div className="menu-group">
          {snapshot?.modules.length ? (
            <div className="menu-item data-readonly-item data-pie-item">
              <ModulePieChart modules={snapshot.modules} totalBytes={snapshot.totalBytes} />
            </div>
          ) : (
            <div className="menu-item data-readonly-item">
              <DataSettingsIcon icon={Database} color={BINDING_ACCENTS.api} />
              <div className="menu-label-group">
                <span className="menu-label">正在统计</span>
                <span className="menu-desc">读取本地存储中</span>
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="data-section">
        <DataSectionTitle>Local Protection</DataSectionTitle>
        <div className="menu-group">
          <div className="menu-item data-readonly-item">
            <DataSettingsIcon icon={ShieldCheck} color={persisted ? BINDING_ACCENTS.embedding : BINDING_ACCENTS.regex} />
            <div className="menu-label-group">
              <span className="menu-label">浏览器持久化保护</span>
              <span className="menu-desc">{persistSupported ? persisted ? "已开启；关闭需到浏览器网站设置中撤销" : "降低被自动清理的概率，但不能替代备份" : "当前浏览器不支持持久化申请，请依赖文件备份"}</span>
            </div>
            <span className="menu-right">
              <Toggle checked={Boolean(persisted)} onChange={handlePersistToggle} disabled={!persistSupported || Boolean(busy && !persisted)} />
            </span>
          </div>
        </div>
      </div>

      <div className="data-section">
        <DataSectionTitle>Storage Compression</DataSectionTitle>
        <div className="menu-group">
          <div className="menu-item data-readonly-item">
            <DataSettingsIcon icon={Minimize2} color={BINDING_ACCENTS.embedding} />
            <div className="menu-label-group">
              <span className="menu-label">数据一键瘦身（不删内容）</span>
              <span className="menu-desc">
                保留全部正在使用的内容、资金资产、主题预设、商品卡片与小红书历史回滚副本：静态图转 WebP、存量重复主题素材跨 ID 安全去重合并、桌面小组件/主题预设/桌宠/音乐背景与小红书 V2 残留内联图外置去重、反查手机回放帧压图并回收孤儿图、阅读背景图转 WebP 与旧表去冗余、24 小时宽限安全回收无引用孤儿主题素材，并对大文本 KV 启用无损 gzip 落盘压缩（GIF/SVG/APNG/动图 WebP 原样保留）。
              </span>
            </div>
          </div>
          <div className="menu-item data-readonly-item">
            <div className="menu-label-group">
              <span className="menu-label">优化状态</span>
              <span className="menu-desc">
                {optimizeState.lastRunAt ? `上次优化：${formatTime(optimizeState.lastRunAt)}。` : "尚未对存量数据执行一键瘦身（新增数据已自动启用压缩与去重）。"}
                {optimizeState.lastResult ? formatStorageOptimizeResult(optimizeState.lastResult) : ""}
                {optimizeState.lastError ? ` 最近错误：${optimizeState.lastError}` : ""}
              </span>
            </div>
          </div>
          {busy === "数据瘦身中" && optimizeProgress && (
            <div className="data-cloud-form" style={{ paddingTop: 0 }}>
              <div className="data-cloud-progress" role="status">
                <div className="data-cloud-progress-track">
                  <div className="data-cloud-progress-fill" style={{ width: `${Math.min(100, Math.round(optimizeProgress.percent))}%` }} />
                </div>
                <span className="data-cloud-progress-text">{optimizeProgress.detail} · {Math.round(optimizeProgress.percent)}%</span>
              </div>
            </div>
          )}
          <div className="data-menu-actions data-menu-actions-single">
            <button
              type="button"
              className={`ui-btn ui-btn-primary ${busy === "数据瘦身中" ? "is-busy" : ""}`}
              onClick={() => setConfirmRequest({ type: "lossless-optimize" })}
              disabled={Boolean(busy)}
            >
              {busy === "数据瘦身中" ? <><Loader2 size={16} className="animate-spin" /> 瘦身优化中…</> : <><Minimize2 size={16} /> 存量数据一键瘦身</>}
            </button>
          </div>
        </div>
      </div>

      <div className="data-section">
        <DataSectionTitle>Media Cleanup</DataSectionTitle>
        <div className="menu-group">
          <div className="menu-item data-readonly-item">
            <DataSettingsIcon icon={Archive} color={CONTENT_APP_ACCENTS.moments} />
            <div className="menu-label-group">
              <span className="menu-label">图片/多媒体文件自动压缩及清理</span>
              <span className="menu-desc">开启后每天最多执行一次：4 天以上压缩聊天、朋友圈、小红书动态图片；7 天以上清理聊天图片、朋友圈/小红书真实图和本地音乐。壁纸、图标、dock、字体等常驻资源不纳入自动清理。</span>
            </div>
            <span className="menu-right">
              <Toggle checked={mediaConfig.enabled} onChange={updateMediaMaintenance} disabled={Boolean(busy)} />
            </span>
          </div>
          <div className="menu-item data-readonly-item">
            <div className="menu-label-group">
              <span className="menu-label">清理状态</span>
              <span className="menu-desc">
                {mediaState.lastRunAt ? `上次执行：${formatTime(mediaState.lastRunAt)}。` : "尚未执行。"}
                {mediaState.lastResult ? formatMediaMaintenanceResult(mediaState.lastResult) : ""}
                {mediaState.lastError ? ` 最近错误：${mediaState.lastError}` : ""}
              </span>
            </div>
          </div>
          <div className="data-menu-actions">
            <button
              type="button"
              className={`ui-btn ui-btn-primary ${busy === "媒体清理中" ? "is-busy" : ""}`}
              onClick={() => setConfirmRequest({ type: "media-maintenance" })}
              disabled={Boolean(busy)}
            >
              {busy === "媒体清理中" ? <><Loader2 size={16} className="animate-spin" /> 执行中…</> : <><Archive size={16} /> 立即执行</>}
            </button>
            <button
              type="button"
              className={`ui-btn ui-btn-outline ${busy === "孤儿素材清理中" ? "is-busy" : ""}`}
              onClick={() => setConfirmRequest({ type: "orphan-theme" })}
              disabled={Boolean(busy)}
            >
              {busy === "孤儿素材清理中" ? <><Loader2 size={16} className="animate-spin" /> 清理中…</> : <><Trash2 size={16} /> 清理未引用主题素材</>}
            </button>
          </div>
        </div>
      </div>

      <div className="data-section">
        <DataSectionTitle>Chat Memory Guard</DataSectionTitle>
        <div className="menu-group">
          <div className="menu-item">
            <DataSettingsIcon icon={ShieldCheck} color={BINDING_ACCENTS.api} />
            <div className="menu-label-group">
              <span className="menu-label">聊天低内存保护模式（防 iOS 闪退）</span>
              <span className="menu-desc">
                {lowMemoryProtection
                  ? "已开启：聊天室保活上限 1 个（切走即卸载释放显存）、DOM 封顶 80 条、API 日志收紧至 1MB / 30 条、流式回复 100ms 节流、生成期临时关毛玻璃、回复后重任务错峰执行。"
                  : "已关闭：聊天室将不限制 DOM 上限且保持全特效渲染。"}
                {!lowMemoryProtection && chatModuleBytes >= 20 * 1024 * 1024
                  ? ` 当前聊天数据已达 ${formatBytes(chatModuleBytes)}，强烈建议开启以防止 iOS 闪退。`
                  : ""}
              </span>
            </div>
            <div className="menu-right">
              <Toggle
                checked={lowMemoryProtection}
                onChange={handleToggleLowMemoryProtection}
                aria-label="聊天低内存保护模式"
              />
            </div>
          </div>

          <div
            className="menu-item"
            role="button"
            tabIndex={0}
            onClick={() => {
              if (!blackboxOpen) handleRefreshBlackbox();
              setBlackboxOpen((prev) => !prev);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                if (!blackboxOpen) handleRefreshBlackbox();
                setBlackboxOpen((prev) => !prev);
              }
            }}
          >
            <DataSettingsIcon
              icon={Activity}
              color={blackbox?.abnormalPrevExit ? "#E5484D" : BINDING_ACCENTS.memory}
            />
            <div className="menu-label-group">
              <span className="menu-label">
                全局崩溃黑匣子（最近 15 条轨迹）
                {blackbox?.abnormalPrevExit ? " · 检测到异常退出" : ""}
              </span>
              <span className="menu-desc">
                {blackbox?.abnormalPrevExit
                  ? `上次疑似异常强杀（最后一步：${blackbox.prevCrashLastStep || "未知"}），展开可查看并一键复制死前轨迹。`
                  : `同步记录关键重型操作轨迹（独立 localStorage，< 3KB），当前会话已记 ${blackbox?.entries.length ?? 0} 条。`}
              </span>
            </div>
            <div className="menu-right">
              {blackboxOpen ? <ChevronUp size={18} /> : <ChevronDown size={18} />}
            </div>
          </div>

          {blackboxOpen && blackbox && (
            <div className="data-cloud-form" style={{ gap: 10 }}>
              {blackbox.abnormalPrevExit && blackbox.prevCrashEntries.length > 0 && (
                <div className="data-cloud-result is-err" style={{ textAlign: "left" }}>
                  <div style={{ fontWeight: 600, marginBottom: 6 }}>
                    ⚠️ 上次异常退出前最后 {blackbox.prevCrashEntries.length} 条轨迹
                    {blackbox.prevCrashAt ? `（${new Date(blackbox.prevCrashAt).toLocaleString()}）` : ""}
                  </div>
                  <div style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 11, lineHeight: 1.5, wordBreak: "break-all" }}>
                    {blackbox.prevCrashEntries.map((entry, idx) => (
                      <div key={`prev-${idx}-${entry.t}`}>
                        {String(idx + 1).padStart(2, "0")}. [{new Date(entry.t).toTimeString().slice(0, 8)}] <strong>{entry.step}</strong>
                        {entry.meta ? ` · ${entry.meta}` : ""}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="data-cloud-status" style={{ textAlign: "left" }}>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>
                  当前会话最近 {blackbox.entries.length} 条轨迹（{blackbox.sessionId}）
                </div>
                <div style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 11, lineHeight: 1.5, wordBreak: "break-all" }}>
                  {blackbox.entries.length === 0 ? (
                    <span>暂无记录</span>
                  ) : (
                    blackbox.entries.map((entry, idx) => (
                      <div key={`cur-${idx}-${entry.t}`}>
                        {String(idx + 1).padStart(2, "0")}. [{new Date(entry.t).toTimeString().slice(0, 8)}] <strong>{entry.step}</strong>
                        {entry.meta ? ` · ${entry.meta}` : ""}
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div className="data-inline-actions" style={{ justifyContent: "flex-end", flexWrap: "wrap", gap: 8 }}>
                <button
                  type="button"
                  className="ui-btn ui-btn-primary py-1 px-3 ts-12"
                  onClick={() => void handleCopyBlackbox()}
                >
                  <Copy size={13} /> 一键复制报告
                </button>
                <button
                  type="button"
                  className="ui-btn ui-btn-outline py-1 px-3 ts-12"
                  onClick={handleRefreshBlackbox}
                >
                  <RotateCcw size={13} /> 刷新
                </button>
                <button
                  type="button"
                  className="ui-btn ui-btn-outline py-1 px-3 ts-12"
                  onClick={handleClearBlackbox}
                >
                  <Trash2 size={13} /> 清空
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="data-section">
        <DataSectionTitle>Storage Space</DataSectionTitle>
        <div className="menu-group">
          <div className="menu-item data-readonly-item">
            <DataSettingsIcon icon={HardDrive} color={BINDING_ACCENTS.api} />
            <div className="menu-label-group">
              <span className="menu-label">存储空间与各软件自主清理</span>
              <span className="menu-desc">
                {spaceScanning
                  ? (spaceScanDetail ?? "扫描中…")
                  : spaceStats
                    ? `共约 ${formatBytes(spaceStats.reduce((sum, item) => sum + item.bytes, 0))}。各软件记录清理前会自动沉淀进独立短期记忆，删除本体不会丢失记忆。`
                    : "扫描各软件记录（聊天、小红书 V2、邮箱、阅读与同人文、查手机、反查手机、剧情、钱包与金融、新版购物、情报、世界与日程等）与多媒体真实落盘占用，按需自主清理"}
              </span>
            </div>
            <div className="menu-right data-inline-actions">
              <button
                type="button"
                className="ui-btn ui-btn-outline py-1 px-3 ts-12"
                onClick={() => void rescanStorageSpace()}
                disabled={spaceScanning || Boolean(busy)}
              >
                {spaceScanning ? <Loader2 size={14} className="animate-spin" /> : spaceStats ? "重新扫描" : "扫描占用"}
              </button>
            </div>
          </div>
          {spaceStats && (() => {
            const visibleStats = showEmptySpaceItems
              ? spaceStats
              : spaceStats.filter((item) => item.bytes > 0 || item.count > 0);
            const hiddenEmptyCount = spaceStats.length - visibleStats.length;
            const appStats = visibleStats.filter((item) => item.group === "app_records");
            const mediaStats = visibleStats.filter((item) => item.group !== "app_records");
            const renderStatRow = (stat: StorageCategoryStat) => (
              <div key={stat.id} className="menu-item data-readonly-item">
                <div className="menu-label-group">
                  <span className="menu-label" style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <span>
                      {stat.label} · {formatBytes(stat.bytes)}{stat.count > 0 ? `（${stat.count} 项）` : ""}
                    </span>
                    {stat.dangerWarning && (
                      <span
                        className="ts-11"
                        style={{
                          padding: "1px 6px",
                          borderRadius: 999,
                          background: "rgba(229, 72, 77, 0.14)",
                          color: "#E5484D",
                          fontWeight: 600,
                          lineHeight: 1.4,
                        }}
                      >
                        高危
                      </span>
                    )}
                  </span>
                  <span className="menu-desc">{stat.description}</span>
                  {stat.note && (
                    <span className="menu-desc" style={{ opacity: 0.78, marginTop: 2 }}>
                      {stat.note}
                    </span>
                  )}
                </div>
                <div className="menu-right data-inline-actions">
                  <button
                    type="button"
                    className={`ui-btn ${stat.dangerWarning ? "ui-btn-danger" : "ui-btn-outline"} py-1 px-3 ts-12`}
                    onClick={() => {
                      setSpaceClearRange(30);
                      setSpaceClearSubKeys(
                        stat.subStats?.length
                          ? (stat.dangerWarning
                              ? []
                              : stat.subStats.filter((sub) => sub.bytes > 0 || sub.count > 0).map((sub) => sub.id))
                          : [],
                      );
                      setSpaceClearPending(stat);
                    }}
                    disabled={Boolean(busy) || spaceScanning || (stat.bytes === 0 && stat.count === 0)}
                  >
                    清理
                  </button>
                </div>
              </div>
            );
            return (
              <>
                {visibleStats.length === 0 && (
                  <div className="menu-item data-readonly-item">
                    <div className="menu-label-group">
                      <span className="menu-label">暂无待清理项目</span>
                      <span className="menu-desc">当前没有可清理的软件历史记录或冗余素材缓存，可点击下方「展开全部」查看全部类目占用。</span>
                    </div>
                  </div>
                )}
                {appStats.length > 0 && (
                  <>
                    <div className="menu-item data-readonly-item">
                      <div className="menu-label-group">
                        <span className="menu-label">各软件记录（删前自动存短期记忆）</span>
                      </div>
                    </div>
                    {appStats.map(renderStatRow)}
                  </>
                )}
                {mediaStats.length > 0 && (
                  <>
                    <div className="menu-item data-readonly-item">
                      <div className="menu-label-group">
                        <span className="menu-label">图片、音频与素材缓存</span>
                      </div>
                    </div>
                    {mediaStats.map(renderStatRow)}
                  </>
                )}
                {(hiddenEmptyCount > 0 || showEmptySpaceItems) && (
                  <div className="menu-item data-readonly-item">
                    <div className="menu-label-group">
                      <span className="menu-desc">
                        {showEmptySpaceItems ? "已展示全部项目（含暂无数据的软件）" : `已折叠 ${hiddenEmptyCount} 项暂无数据的项目`}
                      </span>
                    </div>
                    <div className="menu-right data-inline-actions">
                      <button
                        type="button"
                        className="ui-btn ui-btn-outline py-1 px-3 ts-12"
                        onClick={() => setShowEmptySpaceItems((prev) => !prev)}
                      >
                        {showEmptySpaceItems ? "隐藏空项" : "展开全部"}
                      </button>
                    </div>
                  </div>
                )}
              </>
            );
          })()}
        </div>
      </div>

      <div className="data-section">
        <DataSectionTitle>Export & Import</DataSectionTitle>
        <div className="menu-group">
          <div className="menu-item data-readonly-item">
            <div className="menu-label-group">
              <span className="menu-label">本地常规备份·精简多媒体</span>
              <span className="menu-desc">沿用原有常规多媒体导出设置；头像、主题、图标、壁纸等常驻资源保留。四个图片模块由下方图片专项设置控制，云端备份不受这里影响。</span>
            </div>
            <span className="menu-right">
              <Toggle checked={cloudConfig.excludeMedia} onChange={(checked) => updateCloud({ excludeMedia: checked })} />
            </span>
          </div>
          <ImageBackupPanel selection={imageSelection} onChange={setImageSelection} attached={attachImages} onAttach={setAttachImages} disabled={Boolean(busy)} onBusy={active=>setBusy(active?"图片处理中":null)}/>
          <div className="menu-item data-readonly-item">
            <div className="menu-label-group">
              <span className="menu-label">导出模块</span>
              <span className="menu-desc">已选择 {selectedExportModules.length} / {DATA_MODULES.length} 个模块；收藏可单独取消</span>
            </div>
            <div className="menu-right data-inline-actions">
              <button type="button" className="ui-btn ui-btn-outline py-1 px-3 ts-12" onClick={() => setSelectedExportModules(ALL_MODULE_IDS)}>
                全选
              </button>
              <button type="button" className="ui-btn ui-btn-outline py-1 px-3 ts-12" onClick={() => setSelectedExportModules(getLightModuleIds())}>
                轻量
              </button>
            </div>
          </div>
          <div className="data-chip-panel">
            <ModuleChipSelector
              items={moduleChipItems}
              selectedIds={selectedExportModules}
              onChange={setSelectedExportModules}
              ariaLabel="选择导出模块"
            />
          </div>
          <div className="data-menu-actions">
            <button type="button" className={`ui-btn ui-btn-primary ${busy === "导出中" ? "is-busy" : ""}`} onClick={() => handleExport(selectedExportModules)} disabled={Boolean(busy)}>
              {busy === "导出中" ? <><Loader2 size={16} className="animate-spin" /> 导出中…</> : <><Download size={16} /> 导出备份</>}
            </button>
            <button type="button" className={`ui-btn ui-btn-outline ${busy === "读取备份" ? "is-busy" : ""}`} onClick={() => fileInputRef.current?.click()} disabled={Boolean(busy)}>
              {busy === "读取备份" ? <><Loader2 size={16} className="animate-spin" /> 读取中…</> : <><Upload size={16} /> 导入备份</>}
            </button>
          </div>
          <input
            ref={fileInputRef}
            type="file"
            accept=".aiphone,.zip,application/zip"
            className="hidden"
            onChange={(event) => void handleFileSelected(event.target.files?.[0])}
          />
        </div>
      </div>

      <div className="data-section">
        <DataSectionTitle>Cloud Backup</DataSectionTitle>
        <div className="menu-group">
          <div className="menu-item data-readonly-item">
            <DataSettingsIcon icon={CloudUpload} color={BINDING_ACCENTS.api} />
            <div className="menu-label-group">
              <span className="menu-label">备份到你的 Supabase</span>
              <span className="menu-desc">云端备份与恢复</span>
            </div>
          </div>

          <div className="data-cloud-form">
            <div className="flex items-center gap-3">
              <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${isCloudBackupConfigured(cloudConfig) ? "bg-green-500" : "bg-black/20"}`} />
              <span className="menu-label flex-1">{isCloudBackupConfigured(cloudConfig) ? "已部署" : "未部署"}</span>
              <button
                type="button"
                className="ui-btn ui-btn-outline shrink-0 py-1 px-3 ts-12"
                onClick={() => window.dispatchEvent(new CustomEvent("settings-navigate", { detail: { page: "cloud" } }))}
              >
                {isCloudBackupConfigured(cloudConfig) ? "重新部署" : "去部署"}
              </button>
            </div>

            <div className="data-cloud-actions">
              <button
                type="button"
                className={`ui-btn ui-btn-primary ${cloudBackingUp ? "is-busy" : ""}`}
                onClick={() => void runBackupNow()}
                disabled={cloudBackingUp || !isCloudBackupConfigured(cloudConfig)}
              >
                {cloudBackingUp ? <><Loader2 size={16} className="animate-spin" /> 备份中…</> : <><CloudUpload size={16} /> 立即备份</>}
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-outline"
                onClick={() => void openRestore()}
                disabled={cloudBackingUp || !isCloudBackupConfigured(cloudConfig)}
              >
                <CloudDownload size={16} /> {showRestore ? "收起" : "云端恢复"}
              </button>
            </div>

            {cloudBackingUp && cloudProgress && (
              <div className="data-cloud-progress" role="status">
                <div className="data-cloud-progress-track">
                  <div className="data-cloud-progress-fill" style={{ width: `${Math.min(100, Math.round(cloudProgress.percent))}%` }} />
                </div>
                <span className="data-cloud-progress-text">{cloudProgress.detail} · {Math.round(cloudProgress.percent)}%</span>
              </div>
            )}

            {cloudState.lastCreatedAt && (
              <div className="data-cloud-status">
                上次备份：{formatTime(cloudState.lastCreatedAt)}
                {typeof cloudState.lastTotalBytes === "number" ? ` · ${formatBytes(cloudState.lastTotalBytes)}` : ""}
                {cloudState.lastResult === "anomaly" ? " · ⚠️ 待复核（数据异常变小）" : ""}
                {cloudState.lastResult === "skipped" ? " · 无变化已跳过" : ""}
              </div>
            )}
            {cloudState.lastResult === "error" && cloudState.lastError && (
              <div className="data-cloud-result is-err" role="status">
                最近一次云备份失败：{cloudState.lastError}
              </div>
            )}

            {showRestore && (
              <div className="data-cloud-restore">
                <div className="data-cloud-status">恢复会合并写入：同 ID 以云端为准，本机额外数据会保留。</div>
                {busy === "恢复中" ? (
                  <div className="data-cloud-progress" role="status">
                    <div className="data-cloud-progress-track">
                      <div className="data-cloud-progress-fill" style={{ width: `${Math.min(100, Math.round(cloudProgress?.percent ?? 0))}%` }} />
                    </div>
                    <span className="data-cloud-progress-text">
                      {cloudProgress ? `${cloudProgress.detail} · ${Math.round(cloudProgress.percent)}%` : "正在从云端恢复，请稍候…"}
                    </span>
                  </div>
                ) : restoreLoading ? (
                  <div className="data-cloud-status"><Loader2 size={14} className="animate-spin" /> 读取云端备份…</div>
                ) : restoreList.length === 0 ? (
                  <div className="data-cloud-status">云端还没有备份。</div>
                ) : (
                  <ul className="data-cloud-restore-list">
                    {restoreList.map((item) => (
                      <li key={item.name} className="data-cloud-restore-item">
                        <div className="menu-label-group">
                          <span className="menu-label">
                            {formatTime(item.createdAt)}{item.error ? " · 清单损坏" : item.quarantine ? " · 待复核" : ""}
                          </span>
                          <span className="menu-desc">
                            {item.error ?? `${formatBytes(item.totalBytes)} · ${item.totalRecords} 项`}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="ui-btn ui-btn-outline py-1 px-3 ts-12"
                          onClick={() => setRestorePending({ item })}
                          disabled={Boolean(busy) || Boolean(item.error)}
                        >
                          恢复
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>

          <div className="menu-item data-readonly-item">
            <div className="menu-label-group">
              <span className="menu-label">自动备份</span>
              <span className="menu-desc">开启后按间隔在后台静默备份。</span>
            </div>
            <span className="menu-right">
              <Toggle
                checked={cloudConfig.enabled}
                onChange={(checked) => updateCloud({ enabled: checked })}
                disabled={!isCloudBackupConfigured(cloudConfig)}
              />
            </span>
          </div>

          <div className="data-cloud-options">
            <label className="data-cloud-field">
              <span className="menu-desc ml-1">备份间隔</span>
              <Select
                value={String(cloudConfig.intervalHours)}
                onChange={(e) => updateCloud({ intervalHours: Number(e.target.value) })}
                disabled={!cloudConfig.enabled}
              >
                <option value="0.5">每 30 分钟</option>
                <option value="1">每小时</option>
                <option value="6">每 6 小时</option>
                <option value="12">每 12 小时</option>
                <option value="24">每天</option>
              </Select>
            </label>
            <label className="data-cloud-field">
              <span className="menu-desc ml-1">保留份数</span>
              <Select
                value={String(cloudConfig.keepCount)}
                onChange={(e) => updateCloud({ keepCount: Number(e.target.value) })}
                disabled={!cloudConfig.enabled}
              >
                <option value="2">2 份</option>
                <option value="3">3 份</option>
              </Select>
            </label>
          </div>
        </div>
      </div>

      {spaceClearPending && (() => {
        const hasSubStats = Boolean(spaceClearPending.subStats && spaceClearPending.subStats.length > 0);
        const subSelectedCount = hasSubStats ? spaceClearSubKeys.length : 1;
        const selectedSubBytes = hasSubStats
          ? (spaceClearPending.subStats ?? [])
              .filter((sub) => spaceClearSubKeys.includes(sub.id))
              .reduce((sum, sub) => sum + sub.bytes, 0)
          : spaceClearPending.bytes;
        const canConfirmClear = !busy && (!hasSubStats || subSelectedCount > 0);
        return (
          <div className="modal-overlay" data-ui="modal" onClick={() => { if (!busy) setSpaceClearPending(null); }}>
            <div className="modal-dialog data-import-modal" data-ui="modal-dialog" onClick={(e) => e.stopPropagation()}>
              <div className="modal-header" data-ui="modal-header">
                <h3 className="modal-title">清理{spaceClearPending.label}</h3>
              </div>
              <div className="modal-body" data-ui="modal-body" style={{ textAlign: "left", width: "100%" }}>
                {spaceClearPending.dangerWarning && (
                  <div className="data-danger-alert" role="note" style={{ marginBottom: 12 }}>
                    <span className="data-danger-icon" aria-hidden="true">
                      <AlertTriangle size={16} strokeWidth={2.1} />
                    </span>
                    <div className="data-danger-copy">
                      <span>防误删警示</span>
                      <p>{spaceClearPending.dangerWarning}</p>
                    </div>
                  </div>
                )}
                <p className="menu-desc" style={{ marginBottom: spaceClearPending.note ? 6 : 12 }}>
                  当前占用 {formatBytes(spaceClearPending.bytes)}（{spaceClearPending.count} 项）。{spaceClearPending.description}
                </p>
                {spaceClearPending.note && (
                  <p className="menu-desc" style={{ marginBottom: 12, opacity: 0.78 }}>
                    {spaceClearPending.note}
                  </p>
                )}
                {hasSubStats ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    {(spaceClearPending.subStats ?? []).map((sub) => {
                      const isEmpty = sub.bytes === 0 && sub.count === 0;
                      const checked = spaceClearSubKeys.includes(sub.id);
                      return (
                        <button
                          key={sub.id}
                          type="button"
                          role="checkbox"
                          aria-checked={checked}
                          disabled={isEmpty}
                          className={`ui-btn ${checked ? "ui-btn-danger" : "ui-btn-outline"}`}
                          style={{
                            width: "100%",
                            justifyContent: "space-between",
                            alignItems: "center",
                            textAlign: "left",
                            padding: "10px 12px",
                            gap: 10,
                            opacity: isEmpty ? 0.48 : 1,
                          }}
                          onClick={() => {
                            if (isEmpty) return;
                            setSpaceClearSubKeys((prev) =>
                              prev.includes(sub.id) ? prev.filter((id) => id !== sub.id) : [...prev, sub.id],
                            );
                          }}
                        >
                          <span style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
                            <span style={{ fontWeight: 600 }}>
                              {checked ? "☑ " : "☐ "}{sub.label}
                            </span>
                            {sub.description && (
                              <span className="ts-12" style={{ opacity: 0.78, whiteSpace: "normal" }}>
                                {sub.description}
                              </span>
                            )}
                          </span>
                          <span className="ts-12" style={{ flexShrink: 0, fontWeight: 600 }}>
                            {formatBytes(sub.bytes)}
                          </span>
                        </button>
                      );
                    })}
                    <p className="menu-desc" style={{ marginTop: 2 }}>
                      {subSelectedCount > 0
                        ? `已勾选 ${subSelectedCount} 项，预计释放约 ${formatBytes(selectedSubBytes)}。`
                        : "请先勾选至少一个需要清空的子项。"}
                    </p>
                  </div>
                ) : spaceClearPending.supportsKeepDays ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    {[
                      { value: 30, label: "清理 30 天前的内容", note: "最近 30 天的保留" },
                      { value: 7, label: "清理 7 天前的内容", note: "最近 7 天的保留" },
                      { value: 0, label: "全部清理", note: "该类内容全部删除" },
                    ].map((option) => (
                      <button
                        key={option.value}
                        type="button"
                        className={`ui-btn ${spaceClearRange === option.value ? "ui-btn-primary" : "ui-btn-outline"}`}
                        style={{ width: "100%", justifyContent: "space-between", whiteSpace: "nowrap" }}
                        onClick={() => setSpaceClearRange(option.value)}
                      >
                        <span>{option.label}</span>
                        <span className="ts-12" style={{ opacity: 0.7 }}>{option.note}</span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="menu-desc">该类别将整体清理。建议先做一次备份。</p>
                )}
              </div>
              <div className="modal-footer" data-ui="modal-footer" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <button
                  type="button"
                  className="ui-btn ui-btn-danger"
                  style={{ width: "100%", whiteSpace: "nowrap" }}
                  onClick={() => {
                    const stat = spaceClearPending;
                    const chosenSubKeys = hasSubStats ? [...spaceClearSubKeys] : undefined;
                    setSpaceClearPending(null);
                    void executeStorageClear(stat.id, stat.label, {
                      keepDays: stat.supportsKeepDays ? spaceClearRange : undefined,
                      subKeys: chosenSubKeys,
                    });
                  }}
                  disabled={!canConfirmClear}
                >
                  <Trash2 size={16} /> {hasSubStats && subSelectedCount === 0 ? "请先勾选要清理的项目" : "确认清理"}
                </button>
                <button type="button" className="ui-btn ui-btn-outline" style={{ width: "100%", whiteSpace: "nowrap" }} onClick={() => setSpaceClearPending(null)} disabled={Boolean(busy)}>取消</button>
              </div>
            </div>
          </div>
        );
      })()}

      {pendingExport && (
        <div className="modal-overlay" data-ui="modal" onClick={() => { if (!exportSaving) setPendingExport(null); }}>
          <div className="modal-dialog data-import-modal" data-ui="modal-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header" data-ui="modal-header">
              <h3 className="modal-title">保存备份文件</h3>
            </div>
            <div className="modal-body" data-ui="modal-body" style={{ textAlign: "left", width: "100%" }}>
              <p className="menu-desc" style={{ marginBottom: 12 }}>
                {pendingExport.manifest.modules.length} 个模块 · {formatBytes(pendingExport.manifest.totalBytes)}
                {pendingExport.manifest.imagePackage ? " · 含图片专项" : pendingExport.manifest.mediaExcluded ? " · 常规数据不含多媒体" : ""}
                {pendingExport.manifest.dynamicImageDays ? ` · 动态图片最近${pendingExport.manifest.dynamicImageDays}天` : ""}
              </p>
              <p className="menu-desc">
                {isIOSBrowser()
                  ? "iOS 需要从系统分享面板保存备份文件。请点击下方按钮，然后选择“存储到文件”。"
                  : "备份文件已准备好。请点击下方按钮下载文件。"}
              </p>
            </div>
            <div className="modal-footer" data-ui="modal-footer" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <button type="button" className="ui-btn ui-btn-primary" style={{ width: "100%", whiteSpace: "nowrap" }} onClick={() => void savePendingExport()} disabled={exportSaving}>
                {exportSaving
                  ? <><Loader2 size={16} className="animate-spin" /> {isIOSBrowser() ? "打开中…" : "下载中…"}</>
                  : isIOSBrowser()
                    ? <><Share2 size={16} /> 分享/保存文件</>
                    : <><Download size={16} /> 下载备份文件</>}
              </button>
              <button type="button" className="ui-btn ui-btn-outline" style={{ width: "100%", whiteSpace: "nowrap" }} onClick={() => setPendingExport(null)} disabled={exportSaving}>取消</button>
            </div>
          </div>
        </div>
      )}

      {pendingImport && (
        <div className="modal-overlay" data-ui="modal" onClick={() => { if (!busy) setPendingImport(null); }}>
          <div className="modal-dialog data-import-modal" data-ui="modal-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header" data-ui="modal-header">
              <h3 className="modal-title">导入备份</h3>
            </div>
            <div className="modal-body" data-ui="modal-body" style={{ textAlign: "left", width: "100%" }}>
              <p className="menu-desc" style={{ marginBottom: 12 }}>
                {formatTime(pendingImport.manifest.createdAt)} · {formatBytes(pendingImport.manifest.totalBytes)}
                {pendingImport.manifest.imagePackage ? " · 含图片专项，自动补图" : pendingImport.manifest.mediaExcluded ? " · 常规数据不含多媒体" : ""}
                {pendingImport.manifest.dynamicImageDays ? ` · 动态图片最近${pendingImport.manifest.dynamicImageDays}天` : ""}
              </p>
              <div className="data-inline-actions" style={{ marginBottom: 10 }}>
                <span className="menu-desc" style={{ marginRight: "auto" }}>选择要导入的模块（{selectedImportModules.length} / {pendingImportItems.length}）</span>
                <button type="button" className="ui-btn ui-btn-outline py-1 px-3 ts-12" onClick={() => setSelectedImportModules(pendingImportItems.map((item) => item.id))}>全选</button>
                <button type="button" className="ui-btn ui-btn-outline py-1 px-3 ts-12" onClick={() => setSelectedImportModules([])}>清空</button>
              </div>
              <div className="data-chip-panel">
                <ModuleChipSelector
                  items={pendingImportItems}
                  selectedIds={selectedImportModules}
                  onChange={setSelectedImportModules}
                  ariaLabel="选择导入模块"
                />
              </div>
            </div>
            <div className="modal-footer" data-ui="modal-footer" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <button type="button" className="ui-btn ui-btn-primary" style={{ width: "100%", whiteSpace: "nowrap" }} onClick={() => handleImport(false)} disabled={Boolean(busy)}>
                {busy === "导入中" ? <Loader2 size={16} className="animate-spin" /> : null} 合并导入
              </button>
              <button type="button" className="ui-btn ui-btn-outline" style={{ width: "100%", whiteSpace: "nowrap" }} onClick={() => handleImport(true)} disabled={Boolean(busy)}>
                {busy === "导入中" ? <Loader2 size={16} className="animate-spin" /> : null} 覆盖导入
              </button>
              <button type="button" className="ui-btn ui-btn-outline" style={{ width: "100%", whiteSpace: "nowrap" }} onClick={() => setPendingImport(null)} disabled={Boolean(busy)}>取消</button>
            </div>
          </div>
        </div>
      )}

      <div className="data-section data-cleanup-section">
        <DataSectionTitle>Module Cleanup</DataSectionTitle>
        <div className="data-danger-alert" role="note" aria-label="危险操作提示">
          <span className="data-danger-icon" aria-hidden="true">
            <AlertTriangle size={17} strokeWidth={2.1} />
          </span>
          <div className="data-danger-copy">
            <span>危险操作</span>
            <p>清理会删除所选模块的本地数据。执行前请先导出备份，误删后只能通过备份文件恢复。</p>
          </div>
        </div>
        <div className="menu-group">
          <div className="menu-item data-readonly-item">
            <DataSettingsIcon icon={Trash2} color="#E5484D" />
            <div className="menu-label-group">
              <span className="menu-label">清理模块</span>
              <span className="menu-desc">已选择 {selectedClearModules.length} / {DATA_MODULES.length} 个模块，清理前会先尝试备份</span>
            </div>
            <div className="menu-right data-inline-actions">
              <button type="button" className="ui-btn ui-btn-outline py-1 px-3 ts-12" onClick={() => setSelectedClearModules([])}>
                清空
              </button>
            </div>
          </div>
          <div className="data-chip-panel">
            <ModuleChipSelector
              items={moduleChipItems}
              selectedIds={selectedClearModules}
              onChange={setSelectedClearModules}
              ariaLabel="选择清理模块"
            />
          </div>
          <div className="data-menu-actions data-menu-actions-single">
            <button type="button" className="ui-btn ui-btn-danger" onClick={handleClearSelected} disabled={Boolean(busy)}>
              <Trash2 size={16} /> 清理选中模块
            </button>
          </div>
        </div>
      </div>

      {confirmRequest && (
        <ConfirmDialog
          title={
            confirmRequest.type === "export"
              ? "确认导出备份？"
              : confirmRequest.type === "import"
                ? confirmRequest.overwrite ? "确认覆盖导入？" : "确认合并导入？"
                : confirmRequest.type === "lossless-optimize"
                  ? "开始存量数据一键瘦身？"
                  : confirmRequest.type === "media-maintenance"
                    ? "确认立即清理媒体？"
                    : confirmRequest.type === "orphan-theme"
                      ? "确认清理未引用主题素材？"
                      : "确认清理模块？"
          }
          message={
            confirmRequest.type === "export"
              ? `将导出以下模块：${confirmRequest.labels}。头像和主题等常驻资源完整保留；语音、视频按原有常规设置。${confirmRequest.images ? "同时扫描并加入所选图片专项，文件会增大。" : "内容图片由图片专项单独导出。"}是否继续？`
              : confirmRequest.type === "import"
                ? confirmRequest.overwrite
                  ? `覆盖导入会用备份中的数据覆盖已选模块：${confirmRequest.labels}。建议先导出当前数据。是否继续？`
                  : `将合并导入以下模块：${confirmRequest.labels}。列表型数据会按 ID 去重合并，同 ID 项以备份为准。是否继续？`
                : confirmRequest.type === "lossless-optimize"
                  ? "本次瘦身不删除任何正在使用的内容、账户资金、银行卡、已保存主题预设、聊天商品卡片快照或小红书历史回滚副本，仅执行：静态图转 WebP、主题素材转原生 Blob、存量相同内容主题素材跨 ID 安全去重合并（重指向引用并经全库二次零引用复扫保护）、桌面小组件/主题预设/桌宠/音乐背景与小红书 V2 残留内联图外置去重、反查手机回放帧压图并回收孤儿图、阅读背景图瘦身与旧表去冗余、24 小时宽限安全回收无引用孤儿主题素材、清理过期缓存与对大文本 KV 启用无损 gzip 落盘压缩（GIF/SVG/APNG/动图 WebP 原样保留）。数据较多时可能需要数十秒，期间请勿关闭页面。是否开始？"
                  : confirmRequest.type === "media-maintenance"
                    ? "将按规则压缩/清理过期动态媒体：4 天以上压缩图片，7 天以上清理聊天图片、朋友圈/小红书真实图和本地音乐，并清理确定无引用的旧主题素材。壁纸、图标、dock、字体等仍在引用的常驻资源不会删除。是否继续？"
                    : confirmRequest.type === "orphan-theme"
                      ? "将扫描当前仍被引用的主题素材，只删除确定无引用的旧图片、旧字体、旧 dock、旧图标皮肤等素材。是否继续？"
                      : `清理 ${confirmRequest.labels} 会删除对应数据。建议先备份。是否继续？`
          }
          icon={confirmRequest.type === "export" ? Download : confirmRequest.type === "import" ? Upload : confirmRequest.type === "lossless-optimize" ? Minimize2 : confirmRequest.type === "media-maintenance" ? Archive : AlertTriangle}
          variant={confirmRequest.type === "clear" || confirmRequest.type === "media-maintenance" || confirmRequest.type === "orphan-theme" || (confirmRequest.type === "import" && confirmRequest.overwrite) ? "danger" : "action"}
          confirmLabel={
            confirmRequest.type === "export"
              ? "确认导出"
              : confirmRequest.type === "import"
                ? confirmRequest.overwrite ? "确认覆盖" : "确认导入"
                : confirmRequest.type === "lossless-optimize"
                  ? "开始瘦身"
                  : confirmRequest.type === "media-maintenance"
                    ? "立即执行"
                    : "确认清理"
          }
          onConfirm={handleConfirmRequest}
          onCancel={() => setConfirmRequest(null)}
        />
      )}

      {restorePending && (
        <ConfirmDialog
          title="确认从云端恢复？"
          message={`将把 ${formatTime(restorePending.item.createdAt)} 这份云端备份合并到本机数据；本机没有的数据会新增，同 ID 数据以云端为准，本机额外数据会保留。建议先「立即备份」当前数据。是否继续？`}
          icon={CloudDownload}
          variant="action"
          confirmLabel="确认恢复"
          onConfirm={() => { const pending = restorePending; setRestorePending(null); if (pending) void confirmRestore(pending); }}
          onCancel={() => setRestorePending(null)}
        />
      )}

      {/* 不给遮罩挂 onClick：这条必须让用户显式选一个，误触关掉就等于没提示过。 */}
      {restartNotice && (
        <div className="modal-overlay" data-ui="modal">
          <div className="modal-dialog" data-ui="modal-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header" data-ui="modal-header">
              <div className="ui-icon-circle"><RotateCcw size={20} /></div>
              <h3 className="modal-title">{restartNotice.title}</h3>
            </div>
            <div className="modal-body" data-ui="modal-body" style={{ textAlign: "left", width: "100%" }}>
              <p style={{ whiteSpace: "pre-line" }}>{buildRestartMessage(restartNotice.summary)}</p>
            </div>
            <div className="modal-footer" data-ui="modal-footer" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <button
                type="button"
                className="ui-btn ui-btn-primary"
                style={{ width: "100%", whiteSpace: "nowrap" }}
                onClick={() => window.location.reload()}
              >
                <RotateCcw size={16} /> 立即重启
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
