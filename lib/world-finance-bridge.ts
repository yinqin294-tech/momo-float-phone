import { formatIsoDate, parseIsoDate } from "./calendar-utils";
import { getCharAccountId } from "./account-types";
import { loadCharacterWorldGroups } from "./character-world-storage";
import {
  autoGeneratePlaceCoordinates,
  loadAllFacingAtlases,
  loadFacingAtlases,
  mapResidentIds,
  notifyFacingMapUpdated,
  updateFacingAtlas,
  type FacingAtlas,
  type MapPlace,
} from "./facing-map-storage";
import { facingId } from "./facing-storage";
import {
  FINANCE_UPDATED_EVENT,
  clampNumber,
  emitFinanceDomainEvent,
  loadAccountFinanceHot,
  loadBankProfile,
  loadCompanyRegistry,
  loadFinanceGlobalSettings,
  loadStockMarket,
  saveBankProfile,
  saveStockMarket,
} from "./finance-storage";
import type { BankProfileCold, CompanyRegistryEntry, StockItem } from "./finance-types";
import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import { loadRecentWorldEvents, publishWorldEvent, subscribeWorldEvents } from "./world-event-bus";
import { resolveEffectiveSuddenEventConfig } from "./sudden-event-engine";
import { loadWorldScheduleSettings } from "./world-schedule-settings";
import type { WorldEvent } from "./world-schedule-types";

const WORLD_FINANCE_GUARD_KEY = "ai_phone_world_finance_guard_v1";
registerKvMigration(WORLD_FINANCE_GUARD_KEY);

const WORLD_DYNAMICS_MAX_CHARS = 60;
const DAY_MS = 86_400_000;

type ImpactBucketState = {
  /** 经过时间衰减后的短期累计偏移量（如股票 trendBias 累计值） */
  cumulative: number;
  /** 上次触发该目标事件的时间戳（毫秒） */
  lastEventAtMs: number;
  /** 上次更新衰减的时间戳（毫秒） */
  updatedAtMs: number;
};

type WorldFinanceGuardStore = {
  /** key: "co:<codeOrName>" | "ind:<industry>" | "rate:global" */
  buckets: Record<string, ImpactBucketState>;
  /** 上次顺带产出全局事件的时间戳（毫秒） */
  lastGlobalEventAtMs: number;
  /** 已处理过的世界事件 ID 尾部缓存（防止重复消费） */
  handledEventIds: string[];
};

let bridgeInitialized = false;
let unsubscribeWorldBus: (() => void) | null = null;
let financeSyncTimer: ReturnType<typeof setTimeout> | null = null;

function normalizeKey(text?: string | null): string {
  return (text || "").trim().toLowerCase().replace(/[\s·\-_・,，.。()（）]/g, "");
}

function loadGuardStore(): WorldFinanceGuardStore {
  const empty: WorldFinanceGuardStore = { buckets: {}, lastGlobalEventAtMs: 0, handledEventIds: [] };
  if (typeof window === "undefined") return empty;
  try {
    const raw = kvGet(WORLD_FINANCE_GUARD_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<WorldFinanceGuardStore>;
    return {
      buckets: parsed.buckets && typeof parsed.buckets === "object" ? parsed.buckets : {},
      lastGlobalEventAtMs: Number.isFinite(parsed.lastGlobalEventAtMs) ? Number(parsed.lastGlobalEventAtMs) : 0,
      handledEventIds: Array.isArray(parsed.handledEventIds) ? parsed.handledEventIds.slice(-60) : [],
    };
  } catch {
    return empty;
  }
}

function saveGuardStore(store: WorldFinanceGuardStore): void {
  if (typeof window === "undefined") return;
  // 控制存储体积（最多保留最近 40 个活跃桶）
  const entries = Object.entries(store.buckets)
    .sort((a, b) => (b[1].updatedAtMs || 0) - (a[1].updatedAtMs || 0))
    .slice(0, 40);
  const trimmed: WorldFinanceGuardStore = {
    buckets: Object.fromEntries(entries),
    lastGlobalEventAtMs: store.lastGlobalEventAtMs,
    handledEventIds: store.handledEventIds.slice(-60),
  };
  kvSet(WORLD_FINANCE_GUARD_KEY, JSON.stringify(trimmed));
}

function decayValue(value: number, elapsedHours: number, halfLifeHours: number): number {
  if (elapsedHours <= 0 || halfLifeHours <= 0) return value;
  const factor = Math.pow(0.5, elapsedHours / halfLifeHours);
  const next = value * factor;
  return Math.abs(next) < 0.0001 ? 0 : next;
}

// ── 1. 全局事件低频顺带生成冷却检查 ────────────────────────────────────────────

export function canEmitGlobalWorldEventNow(now = new Date()): boolean {
  const settings = loadWorldScheduleSettings();
  if (!settings.financeEventLinkEnabled) return false;
  const guard = loadGuardStore();
  const cooldownMs = Math.max(60, settings.globalEventCooldownMinutes) * 60_000;
  return now.getTime() - guard.lastGlobalEventAtMs >= cooldownMs;
}

export function markGlobalWorldEventEmitted(now = new Date()): void {
  const guard = loadGuardStore();
  guard.lastGlobalEventAtMs = now.getTime();
  saveGuardStore(guard);
}

// ── 2. 世界事件 → 金融系统订阅处理（股票趋势轻推 + 银行利率平滑浮动 + 防循环护栏） ──

function isInterestRateEvent(event: WorldEvent): boolean {
  const sample = `${event.type} ${event.summary} ${event.impact?.industry || ""}`.toLowerCase();
  return /利率|央行|降息|加息|货币政策|准备金|贴现|基准利率|interest|central.?bank|rate/.test(sample);
}

function applyStockTrendImpact(
  event: WorldEvent,
  guard: WorldFinanceGuardStore,
  nowMs: number,
): { applied: boolean; affectedCodes: string[]; appliedDelta: number } {
  const settings = loadWorldScheduleSettings();
  const impact = event.impact;
  if (!impact || impact.direction === "neutral") {
    return { applied: false, affectedCodes: [], appliedDelta: 0 };
  }

  const market = loadStockMarket();
  if (!market.stocks.length) {
    return { applied: false, affectedCodes: [], appliedDelta: 0 };
  }

  const companyKey = normalizeKey(impact.company);
  const industryKey = normalizeKey(impact.industry);
  const matched: StockItem[] = [];

  if (companyKey) {
    for (const st of market.stocks) {
      const sk = normalizeKey(st.name);
      const ck = normalizeKey(st.code);
      if (sk === companyKey || ck === companyKey || (companyKey.length >= 2 && (sk.includes(companyKey) || companyKey.includes(sk)))) {
        matched.push(st);
      }
    }
  }
  if (matched.length === 0 && industryKey) {
    for (const st of market.stocks) {
      const ik = normalizeKey(st.industry);
      if (ik === industryKey || (industryKey.length >= 2 && (ik.includes(industryKey) || industryKey.includes(ik)))) {
        matched.push(st);
      }
    }
  }
  if (matched.length === 0) {
    return { applied: false, affectedCodes: [], appliedDelta: 0 };
  }

  const cooldownMs = Math.max(10, settings.financeEventCooldownMinutes) * 60_000;
  const halfLifeHours = Math.max(2, settings.financeImpactHalfLifeHours);
  const maxSingle = Math.max(0.002, settings.financeMaxSingleStockBias);
  const maxCumulative = Math.max(maxSingle, settings.financeMaxCumulativeStockBias);
  const sign = impact.direction === "up" ? 1 : -1;
  // 强度 1~3 分别对应单次上限的 35% / 68% / 100%；纯行业级泛事件再折半避免过度波动
  const intensityScale = impact.intensity === 3 ? 1 : impact.intensity === 2 ? 0.68 : 0.35;
  const scopeScale = companyKey ? 1 : 0.55;
  const desiredDelta = sign * maxSingle * intensityScale * scopeScale;

  const affectedCodes: string[] = [];
  let maxAppliedDelta = 0;
  const nextStocks = market.stocks.map(stock => {
    if (!matched.some(m => m.code === stock.code)) return stock;

    const bucketKey = `co:${stock.code}`;
    const prev = guard.buckets[bucketKey];
    if (prev && nowMs - prev.lastEventAtMs < cooldownMs) {
      return stock; // 冷却期内跳过，防止反馈循环
    }

    const elapsedHours = prev ? Math.max(0, (nowMs - prev.updatedAtMs) / 3600_000) : 0;
    const decayedCum = prev ? decayValue(prev.cumulative, elapsedHours, halfLifeHours) : 0;

    // 短期累计影响硬上限夹取
    const targetCum = clampNumber(decayedCum + desiredDelta, -maxCumulative, maxCumulative, decayedCum);
    const actualDelta = Number((targetCum - decayedCum).toFixed(5));
    if (Math.abs(actualDelta) < 0.0002) {
      guard.buckets[bucketKey] = {
        cumulative: decayedCum,
        lastEventAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      return stock;
    }

    guard.buckets[bucketKey] = {
      cumulative: Number(targetCum.toFixed(5)),
      lastEventAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    affectedCodes.push(stock.code);
    if (Math.abs(actualDelta) > Math.abs(maxAppliedDelta)) {
      maxAppliedDelta = actualDelta;
    }

    const nextBias = Number(clampNumber(stock.trendBias + actualDelta, -0.04, 0.04, stock.trendBias).toFixed(4));
    const heatBump = impact.intensity * 2;
    return {
      ...stock,
      trendBias: nextBias,
      heat: Math.round(clampNumber(stock.heat + heatBump, 10, 100, stock.heat)),
    };
  });

  if (affectedCodes.length > 0) {
    saveStockMarket({ ...market, stocks: nextStocks }, { immediate: true });
    emitFinanceDomainEvent("price", {
      summary: `世界事件影响 ${affectedCodes.join("/")} 股价趋势（${sign > 0 ? "偏多" : "偏空"}）`,
      extra: { eventId: event.id, affectedCodes, delta: maxAppliedDelta },
    });
    return { applied: true, affectedCodes, appliedDelta: maxAppliedDelta };
  }

  return { applied: false, affectedCodes: [], appliedDelta: 0 };
}

function applyBankInterestRateImpact(
  event: WorldEvent,
  guard: WorldFinanceGuardStore,
  nowMs: number,
): { applied: boolean; shiftDecimal: number } {
  const settings = loadWorldScheduleSettings();
  const impact = event.impact;
  if (!impact || impact.direction === "neutral") {
    return { applied: false, shiftDecimal: 0 };
  }

  const bucketKey = "rate:global";
  const cooldownMs = Math.max(60, settings.globalEventCooldownMinutes) * 60_000;
  const halfLifeHours = Math.max(4, settings.financeImpactHalfLifeHours * 2);
  const prev = guard.buckets[bucketKey];
  if (prev && nowMs - prev.lastEventAtMs < cooldownMs) {
    return { applied: false, shiftDecimal: 0 };
  }

  // 单次浮动基点上限（如 25bp = 0.0025 = 0.25%），平滑过渡，并受累计浮动上限（±0.01 = ±1%）约束
  const maxStepDecimal = Math.max(0.0005, settings.financeMaxRateShiftBp / 10_000);
  const maxCumDecimal = 0.01;
  const sign = impact.direction === "up" ? 1 : -1;
  const intensityScale = impact.intensity === 3 ? 1 : impact.intensity === 2 ? 0.65 : 0.35;
  const desiredShift = sign * maxStepDecimal * intensityScale;

  const elapsedHours = prev ? Math.max(0, (nowMs - prev.updatedAtMs) / 3600_000) : 0;
  const decayedCum = prev ? decayValue(prev.cumulative, elapsedHours, halfLifeHours) : 0;
  const targetCum = clampNumber(decayedCum + desiredShift, -maxCumDecimal, maxCumDecimal, decayedCum);
  const actualShift = Number((targetCum - decayedCum).toFixed(5));
  if (Math.abs(actualShift) < 0.0001) {
    return { applied: false, shiftDecimal: 0 };
  }

  // 只更新全局银行画像（活期利率 + 新签定期/贷款利率基准），绝不修改任何已签合约的 annualRate
  const profile: BankProfileCold = loadBankProfile();
  const demandShift = actualShift * 0.25; // 活期波动更温和
  const nextProfile: BankProfileCold = {
    ...profile,
    demandAnnualRate: Number(clampNumber(profile.demandAnnualRate + demandShift, 0.001, 0.015, profile.demandAnnualRate).toFixed(4)),
    termTiers: profile.termTiers.map(tier => ({
      ...tier,
      annualRate: Number(clampNumber(tier.annualRate + actualShift, 0.01, 0.06, tier.annualRate).toFixed(4)),
    })),
    creditLoanRateRange: [
      Number(clampNumber(profile.creditLoanRateRange[0] + actualShift, 0.04, 0.12, profile.creditLoanRateRange[0]).toFixed(4)),
      Number(clampNumber(profile.creditLoanRateRange[1] + actualShift, 0.06, 0.18, profile.creditLoanRateRange[1]).toFixed(4)),
    ],
    mortgageLoanRateRange: [
      Number(clampNumber(profile.mortgageLoanRateRange[0] + actualShift * 0.8, 0.025, 0.06, profile.mortgageLoanRateRange[0]).toFixed(4)),
      Number(clampNumber(profile.mortgageLoanRateRange[1] + actualShift * 0.8, 0.035, 0.09, profile.mortgageLoanRateRange[1]).toFixed(4)),
    ],
    updatedAt: new Date(nowMs).toISOString(),
  };

  saveBankProfile(nextProfile);
  guard.buckets[bucketKey] = {
    cumulative: Number(targetCum.toFixed(5)),
    lastEventAtMs: nowMs,
    updatedAtMs: nowMs,
  };
  return { applied: true, shiftDecimal: actualShift };
}

/** 供世界事件总线调用的金融订阅处理器 */
export function handleWorldEventForFinance(event: WorldEvent, now = new Date()): {
  stockApplied: boolean;
  rateApplied: boolean;
  affectedCodes: string[];
} {
  const settings = loadWorldScheduleSettings();
  if (!settings.financeEventLinkEnabled) {
    return { stockApplied: false, rateApplied: false, affectedCodes: [] };
  }
  // 个人突发事件联动开关：关闭后个人事件不再影响股价
  if (event.actorType === "character" && event.actorId) {
    const suddenCfg = resolveEffectiveSuddenEventConfig(event.actorId);
    if (!suddenCfg.allowFinanceImpact) {
      return { stockApplied: false, rateApplied: false, affectedCodes: [] };
    }
  }

  const guard = loadGuardStore();
  if (guard.handledEventIds.includes(event.id)) {
    return { stockApplied: false, rateApplied: false, affectedCodes: [] };
  }

  const nowMs = now.getTime();
  let stockApplied = false;
  let rateApplied = false;
  let affectedCodes: string[] = [];

  if (event.source === "global" || isInterestRateEvent(event)) {
    if (isInterestRateEvent(event)) {
      const rateRes = applyBankInterestRateImpact(event, guard, nowMs);
      rateApplied = rateRes.applied;
    }
    if (event.impact?.company || event.impact?.industry) {
      const stockRes = applyStockTrendImpact(event, guard, nowMs);
      stockApplied = stockRes.applied;
      affectedCodes = stockRes.affectedCodes;
    }
  } else if (event.impact?.company || event.impact?.industry) {
    const stockRes = applyStockTrendImpact(event, guard, nowMs);
    stockApplied = stockRes.applied;
    affectedCodes = stockRes.affectedCodes;
  }

  guard.handledEventIds.push(event.id);
  saveGuardStore(guard);
  return { stockApplied, rateApplied, affectedCodes };
}

// ── 3. 地图同步金融系统中的银行与角色公司（金融系统优先，删除其余重复标点） ──────

function isBankLikePlace(place: MapPlace): boolean {
  const text = `${place.name || ""} ${place.description || ""}`;
  return /银行|支行|分行|营业厅|bank/i.test(text);
}

function isSameOrDuplicateCompanyPlace(
  place: MapPlace,
  company: CompanyRegistryEntry,
  ownerCharId?: string,
): boolean {
  const pk = normalizeKey(place.name);
  const ck = normalizeKey(company.name);
  if (!pk || !ck) return false;
  if (pk === ck) return true;
  if (ck.length >= 2 && pk.length >= 2 && (pk.includes(ck) || ck.includes(pk))) {
    return true;
  }
  // 若地图上已有「某某的公司 / 公司总部」等通用重复办公点且描述/归属匹配同一角色，也视为被金融公司覆盖的重复点
  if (
    ownerCharId
    && place.category === "work"
    && place.id !== `fin_co_${company.id}`
    && place.description?.includes(company.ownerName)
    && /公司|集团|工作室|企业/.test(place.name)
  ) {
    return true;
  }
  return false;
}

function extractOwnerCharacterId(company: CompanyRegistryEntry): string | undefined {
  if (company.ownerId.startsWith("char:")) {
    return company.ownerId.slice(5) || undefined;
  }
  if (company.relatedCharacterId?.startsWith("char:")) {
    return company.relatedCharacterId.slice(5) || undefined;
  }
  if (company.relatedCharacterId) {
    return company.relatedCharacterId;
  }
  return undefined;
}

/**
 * 将金融系统中的全局银行与该世界角色名下公司同步到面对面本地主地图：
 * - 以金融系统中的银行和公司为唯一优先权威；
 * - 若地图上存在同义/重复银行标点或重复公司标点，保留金融权威标点并删除其余重复标点；
 * - 零 AI 调用，严格按世界居民隔离（只同步属于该世界的角色公司）。
 */
export async function syncFinanceLandmarksToAtlases(targetWorldId?: string): Promise<{
  updatedAtlasIds: string[];
  removedDuplicateCount: number;
  syncedCount: number;
}> {
  if (typeof window === "undefined") {
    return { updatedAtlasIds: [], removedDuplicateCount: 0, syncedCount: 0 };
  }

  const bank = loadBankProfile();
  const registry = loadCompanyRegistry();
  const worldGroups = loadCharacterWorldGroups();
  const allAtlases = targetWorldId ? loadFacingAtlases(targetWorldId) : loadAllFacingAtlases();

  // 每个世界只在本地主地图（非境外旅途地图）同步银行和角色公司
  const primaryByWorld = new Map<string, FacingAtlas>();
  for (const atlas of allAtlases) {
    if (atlas.isForeign) continue;
    if (!primaryByWorld.has(atlas.worldId)) {
      primaryByWorld.set(atlas.worldId, atlas);
    }
  }

  const updatedAtlasIds: string[] = [];
  let removedDuplicateCount = 0;
  let syncedCount = 0;

  for (const [worldId, atlas] of primaryByWorld.entries()) {
    const rootPage = atlas.pages[0];
    if (!rootPage) continue;

    const residents = new Set(mapResidentIds(atlas));
    const worldGroup = worldGroups.find(g => g.id === worldId);
    const worldMemberSet = new Set<string>([...residents, ...(worldGroup?.memberIds ?? [])]);

    // 筛选属于当前世界角色（或用户本人）的公司
    const scopedCompanies = registry.companies.filter(co => {
      if (co.ownerId === "user") return true;
      const cid = extractOwnerCharacterId(co);
      if (!cid) return false;
      return worldMemberSet.has(cid);
    });

    let changed = false;
    let nextPlaces = [...rootPage.places];

    // A) 银行标点：以金融系统 bankProfile.bankName 为先，删除其余重复银行标点
    const canonicalBankId = `fin_bank_${normalizeKey(bank.bankName).slice(0, 18) || "main"}`;
    const bankPlaces = nextPlaces.filter(p => p.id === canonicalBankId || isBankLikePlace(p));
    const existingPrimaryBank = bankPlaces.find(p => p.id === canonicalBankId) ?? bankPlaces[0];

    if (bankPlaces.length > 1) {
      const keepId = existingPrimaryBank.id;
      const beforeLen = nextPlaces.length;
      nextPlaces = nextPlaces.filter(p => p.id === keepId || !isBankLikePlace(p));
      removedDuplicateCount += Math.max(0, beforeLen - nextPlaces.length);
      changed = true;
    }

    if (existingPrimaryBank) {
      const idx = nextPlaces.findIndex(p => p.id === existingPrimaryBank.id);
      if (idx >= 0) {
        const cur = nextPlaces[idx];
        const expectedDesc = `金融系统主银行 · 客户经理：${bank.managerName}`;
        if (cur.name !== bank.bankName || cur.description !== expectedDesc) {
          nextPlaces[idx] = {
            ...cur,
            name: bank.bankName,
            category: "work",
            description: expectedDesc,
          };
          changed = true;
          syncedCount += 1;
        }
      }
    } else {
      const pt = autoGeneratePlaceCoordinates(
        { places: nextPlaces, vectorLayer: rootPage.vectorLayer },
        { name: bank.bankName, category: "work" },
      );
      nextPlaces.push({
        id: canonicalBankId,
        name: bank.bankName,
        description: `金融系统主银行 · 客户经理：${bank.managerName}`,
        category: "work",
        x: pt.x,
        y: pt.y,
        city: atlas.city,
        country: atlas.country,
        source: "manual",
      });
      changed = true;
      syncedCount += 1;
    }

    // B) 角色公司标点：以金融公司注册表为先，清理同公司/同角色重复公司标点
    for (const company of scopedCompanies) {
      const canonicalCoId = `fin_co_${company.id}`;
      const ownerCharId = extractOwnerCharacterId(company);
      const matchedPlaces = nextPlaces.filter(
        p => p.id === canonicalCoId || isSameOrDuplicateCompanyPlace(p, company, ownerCharId),
      );
      const primary = matchedPlaces.find(p => p.id === canonicalCoId) ?? matchedPlaces[0];

      if (matchedPlaces.length > 1) {
        const keepId = primary.id;
        const dupIds = new Set(matchedPlaces.filter(p => p.id !== keepId).map(p => p.id));
        const beforeLen = nextPlaces.length;
        nextPlaces = nextPlaces.filter(p => !dupIds.has(p.id));
        removedDuplicateCount += Math.max(0, beforeLen - nextPlaces.length);
        changed = true;
      }

      const expectedDesc = `${company.ownerName}旗下${company.industry}公司${company.isListed && company.stockCode ? `（上市代码 ${company.stockCode}）` : ""}`;
      if (primary) {
        const idx = nextPlaces.findIndex(p => p.id === primary.id);
        if (idx >= 0) {
          const cur = nextPlaces[idx];
          if (cur.name !== company.name || cur.description !== expectedDesc || cur.category !== "work") {
            nextPlaces[idx] = {
              ...cur,
              name: company.name,
              category: "work",
              description: expectedDesc,
            };
            changed = true;
            syncedCount += 1;
          }
        }
      } else {
        const pt = autoGeneratePlaceCoordinates(
          { places: nextPlaces, vectorLayer: rootPage.vectorLayer },
          { name: company.name, category: "work" },
        );
        nextPlaces.push({
          id: canonicalCoId,
          name: company.name,
          description: expectedDesc,
          category: "work",
          x: pt.x,
          y: pt.y,
          city: atlas.city,
          country: atlas.country,
          source: "manual",
        });
        changed = true;
        syncedCount += 1;
      }
    }

    if (changed) {
      await updateFacingAtlas(atlas.id, current => ({
        ...current,
        pages: current.pages.map((p, idx) => (idx === 0 ? { ...p, places: nextPlaces } : p)),
      }));
      updatedAtlasIds.push(atlas.id);
      notifyFacingMapUpdated({ atlasId: atlas.id, reason: "finance-landmarks-synced" });
    }
  }

  return { updatedAtlasIds, removedDuplicateCount, syncedCount };
}

// ── 4. 金融反向影响 → 下一次滚动日程的素材（绝不强行改写已有日程） ────────────

export function collectFinanceScheduleHintsForCharacter(
  characterId: string,
  now = new Date(),
): string[] {
  const settings = loadWorldScheduleSettings();
  if (!settings.financeEventLinkEnabled) return [];

  const hints: string[] = [];
  const accountId = getCharAccountId(characterId);
  const fin = loadAccountFinanceHot(accountId);
  const bank = loadBankProfile();
  const market = loadStockMarket();
  const registry = loadCompanyRegistry();
  const todayIso = formatIsoDate(now);
  const todayMs = parseIsoDate(todayIso).getTime();

  // 1) 自家上市公司股价暴跌（单日 <= -5%）→ 催生「紧急会议」素材
  const ownListed = registry.companies.filter(c => c.ownerId === accountId && c.isListed && c.stockCode);
  for (const co of ownListed) {
    const st = market.stocks.find(s => s.code === co.stockCode);
    if (st && st.prevClose > 0) {
      const pct = ((st.price - st.prevClose) / st.prevClose) * 100;
      if (pct <= -5) {
        hints.push(`自家公司「${co.name}」股价大跌(${pct.toFixed(1)}%)，可安排回公司召开紧急会议`);
      } else if (pct >= 6) {
        hints.push(`自家公司「${co.name}」股价大涨(+${pct.toFixed(1)}%)，可安排公司复盘或庆功`);
      }
    }
  }

  // 2) 重仓股大幅下挫 → 关注行情素材
  if (hints.length === 0 && fin.holdings.length > 0) {
    for (const h of fin.holdings) {
      const st = market.stocks.find(s => s.code === h.code);
      if (st && st.prevClose > 0) {
        const pct = ((st.price - st.prevClose) / st.prevClose) * 100;
        if (pct <= -6) {
          hints.push(`持仓股票「${st.name}」大跌(${pct.toFixed(1)}%)，近期可能关注盘面`);
          break;
        }
      }
    }
  }

  // 3) 逾期合约 → 催生「去银行」素材
  const overdueContracts = fin.contracts.filter(c => c.status === "overdue");
  if (overdueContracts.length > 0) {
    hints.push(`名下有 ${overdueContracts.length} 笔逾期合约，可安排前往「${bank.bankName}」协商处理`);
  }

  // 4) 3 天内即将到期的贷款/定期合约 → 催生办理事项素材
  const soonExpiring = fin.contracts.filter(c => {
    if (c.status !== "active" || (c.kind !== "loan" && c.kind !== "term")) return false;
    if (!c.endDate || c.endDate === "9999-12-31") return false;
    const endMs = parseIsoDate(c.endDate).getTime();
    if (!Number.isFinite(endMs)) return false;
    const daysLeft = Math.round((endMs - todayMs) / DAY_MS);
    return daysLeft >= 0 && daysLeft <= 3;
  });
  if (soonExpiring.length > 0) {
    const first = soonExpiring[0];
    hints.push(`${first.kind === "loan" ? "银行贷款" : "定期存单"}即将到期(${first.endDate})，可安排去「${bank.bankName}」办理续期或还款`);
  }

  return hints.slice(0, 3);
}

// ── 5. 提示词「世界动态」（仅在有事件触发时追加，严格 ≤ 60 字） ─────────────────

export function buildWorldDynamicsPromptNote(
  characterId: string,
  now = new Date(),
): string {
  const settings = loadWorldScheduleSettings();
  if (!settings.financeEventLinkEnabled) return "";

  const recent = loadRecentWorldEvents(20);
  if (recent.length === 0) return "";

  const cutoffMs = now.getTime() - DAY_MS;
  const accountId = getCharAccountId(characterId);
  const fin = loadAccountFinanceHot(accountId);
  const registry = loadCompanyRegistry();
  const market = loadStockMarket();

  // 收集与该角色高度相关的公司名和行业名
  const relatedCompanies = new Set<string>();
  const relatedIndustries = new Set<string>();
  for (const co of registry.companies) {
    if (co.ownerId === accountId || co.relatedCharacterId === accountId || co.relatedCharacterId === characterId) {
      relatedCompanies.add(normalizeKey(co.name));
      if (co.industry) relatedIndustries.add(normalizeKey(co.industry));
    }
  }
  for (const h of fin.holdings) {
    const st = market.stocks.find(s => s.code === h.code);
    if (st) {
      relatedCompanies.add(normalizeKey(st.name));
      if (st.industry) relatedIndustries.add(normalizeKey(st.industry));
    }
  }

  // 筛选近 24 小时内的相关事件（全局事件、该角色自身事件、或命中其公司/行业的事件）
  const relevant = [...recent]
    .reverse()
    .filter(ev => {
      const ts = Date.parse(ev.timestamp) || 0;
      if (ts < cutoffMs) return false;
      if (ev.source === "global") return true;
      if (ev.actorId === characterId) return true;
      const coKey = normalizeKey(ev.impact?.company);
      const indKey = normalizeKey(ev.impact?.industry);
      if (coKey && relatedCompanies.has(coKey)) return true;
      if (indKey && relatedIndustries.has(indKey)) return true;
      return false;
    })
    .slice(0, 2);

  if (relevant.length === 0) return "";

  const body = relevant.map(e => e.summary.replace(/[。；;]+$/, "")).join("；");
  const full = `世界动态：${body}`;
  if (full.length <= WORLD_DYNAMICS_MAX_CHARS) return full;
  return `${full.slice(0, WORLD_DYNAMICS_MAX_CHARS - 1)}…`;
}

// ── 5.5 金融 v2 轻量世界层联动：副卡查岗候选 & 私房卡被发现剧情候选 ────────────────

const SUBCARD_AUDIT_PROB: Record<"off" | "low" | "normal" | "high", number> = {
  off: 0,
  low: 0.16,
  normal: 0.35,
  high: 0.65,
};

/**
 * 当角色刷 NPC 签发的副卡（如家族长辈额度卡、公司公务卡）发生大额或高频消费时，
 * 作为世界事件候选提交给事件总线：受全局「副卡查岗倾向」、冷却时间与概率共同控制，绝不强行刷屏。
 */
export function maybePublishSubCardAuditWorldEvent(params: {
  characterId: string;
  characterName: string;
  issuerNpcName: string;
  issuerRelation: string;
  amount: number;
  title: string;
  monthlyUsed: number;
  monthlyLimit: number;
  singleLimit: number;
}): { published: boolean; summary?: string } {
  const finSettings = loadFinanceGlobalSettings();
  const baseProb = SUBCARD_AUDIT_PROB[finSettings.subCardAuditTendency] ?? 0.35;
  if (baseProb <= 0) return { published: false };

  const singleRatio = params.singleLimit > 0 ? params.amount / params.singleLimit : 0;
  const monthlyRatio = params.monthlyLimit > 0 ? params.monthlyUsed / params.monthlyLimit : 0;
  // 只有单笔 >= 单笔上限 65% 或本月已用 >= 75% 才进入查岗候选
  if (singleRatio < 0.65 && monthlyRatio < 0.75) {
    return { published: false };
  }

  const nowMs = Date.now();
  const guard = loadGuardStore();
  const bucketKey = `subcard_audit:${params.characterId}:${normalizeKey(params.issuerNpcName)}`;
  const prev = guard.buckets[bucketKey];
  // 同一持卡人+同一发卡方至少间隔 12 小时冷却
  const cooldownMs = 12 * 3600_000;
  if (prev && nowMs - prev.lastEventAtMs < cooldownMs) {
    return { published: false };
  }

  const boost = monthlyRatio >= 0.9 ? 1.25 : 1;
  const effectiveProb = Math.min(0.85, baseProb * boost);
  if (Math.random() > effectiveProb) {
    return { published: false };
  }

  const reasonText =
    monthlyRatio >= 0.75
      ? `${params.issuerRelation}本月额度已用过半(${Math.round(monthlyRatio * 100)}%)`
      : `刷${params.issuerRelation}单笔大额消费「${params.title.slice(0, 10)}」`;
  const summary = `${params.issuerNpcName}留意到${params.characterName}${reasonText}，可能过问消费去向`;

  const evt = publishWorldEvent({
    actorId: params.characterId,
    actorName: params.characterName,
    actorType: "character",
    type: "subcard_audit",
    summary,
    source: "chat",
    dedupeKey: `subcard_audit:${params.characterId}:${formatIsoDate(new Date(nowMs))}`,
    dedupeWindowMs: 6 * 3600_000,
    visibility: "participants",
  });

  if (evt) {
    guard.buckets[bucketKey] = {
      cumulative: (prev?.cumulative || 0) + 1,
      lastEventAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    saveGuardStore(guard);
    emitFinanceDomainEvent("subcard_audit", {
      accountId: getCharAccountId(params.characterId),
      summary,
      extra: { issuerNpcName: params.issuerNpcName, amount: params.amount },
    });
    return { published: true, summary };
  }
  return { published: false };
}

/** 私房卡被发现/解锁时发布轻量剧情候选事件（冷却防刷，绝不泄露卡号与密码） */
export function publishPrivateStashDiscoveredWorldEvent(params: {
  characterId: string;
  characterName: string;
  cardAliasOrLabel: string;
  discovererName?: string;
}): { published: boolean; summary?: string } {
  const nowMs = Date.now();
  const guard = loadGuardStore();
  const bucketKey = `stash_disc:${params.characterId}`;
  const prev = guard.buckets[bucketKey];
  if (prev && nowMs - prev.lastEventAtMs < 24 * 3600_000) {
    return { published: false };
  }

  const who = (params.discovererName || "对方").trim().slice(0, 10);
  const label = (params.cardAliasOrLabel || "私房卡").trim().slice(0, 12);
  const summary = `${who}发现了${params.characterName}藏起来的「${label}」`;

  const evt = publishWorldEvent({
    actorId: params.characterId,
    actorName: params.characterName,
    actorType: "character",
    type: "stash_discovered",
    summary,
    source: "chat",
    dedupeKey: `stash_disc:${params.characterId}:${formatIsoDate(new Date(nowMs))}`,
    dedupeWindowMs: 12 * 3600_000,
    visibility: "participants",
  });

  if (evt) {
    guard.buckets[bucketKey] = {
      cumulative: 1,
      lastEventAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    saveGuardStore(guard);
    emitFinanceDomainEvent("stash_discovered", {
      accountId: getCharAccountId(params.characterId),
      summary,
    });
    return { published: true, summary };
  }
  return { published: false };
}

// ── 6. 订阅生命周期初始化（由主调度器启动挂载一次） ─────────────────────────────

export function initWorldFinanceBridge(): () => void {
  if (bridgeInitialized) {
    return () => {};
  }
  bridgeInitialized = true;

  unsubscribeWorldBus = subscribeWorldEvents(event => {
    try {
      handleWorldEventForFinance(event, new Date());
    } catch (err) {
      console.warn("[WorldFinanceBridge] event handler failed:", err);
    }
  });

  const onFinanceUpdated = () => {
    if (financeSyncTimer) clearTimeout(financeSyncTimer);
    financeSyncTimer = setTimeout(() => {
      financeSyncTimer = null;
      void syncFinanceLandmarksToAtlases().catch(() => {});
    }, 1200);
  };

  if (typeof window !== "undefined") {
    window.addEventListener(FINANCE_UPDATED_EVENT, onFinanceUpdated);
  }

  // 启动时执行一次轻量金融地标同步与重复清理
  void syncFinanceLandmarksToAtlases().catch(() => {});

  return () => {
    bridgeInitialized = false;
    unsubscribeWorldBus?.();
    unsubscribeWorldBus = null;
    if (financeSyncTimer) {
      clearTimeout(financeSyncTimer);
      financeSyncTimer = null;
    }
    if (typeof window !== "undefined") {
      window.removeEventListener(FINANCE_UPDATED_EVENT, onFinanceUpdated);
    }
  };
}
