// lib/finance-company-engine.ts
// 阶段 B：全局公司注册表（fin:co，≤60家，≤20KB）
// - 画像自动注册角色/用户公司，NPC 公司点开才调 AI 生成并缓存
// - 上市门槛由代码强制校验（默认 large/group），股票代码代码生成保证不重复
// - 老板减持走提议+代码校验，抵押中的股权禁止减持
// - 预留上市/退市/破产事件钩子（留口子不实现复杂剧情）

import { jsonrepair } from "jsonrepair";
import { kvGet, kvRemove, kvSet } from "./kv-db";
import { loadCharacters } from "./character-storage";
import {
  generateAccountRecordId,
  loadAccountHot,
  saveAccountHot,
  seededInt,
  seededRandom,
  toPositiveInt,
} from "./account-storage";
import { earn } from "./account-settlement";
import {
  MAX_COMPANIES,
  SCALE_LABELS,
  SCALE_ORDER,
  clampNumber,
  emitFinanceDomainEvent,
  emitFinanceUpdated,
  generateUniqueStockCode,
  loadCompanyRegistry,
  loadStockMarket,
  resolveFinanceApiConfig,
  saveCompanyRegistry,
  saveStockMarket,
  syncAccountNonCashReferences,
} from "./finance-storage";
import type {
  CompanyDetailArchive,
  CompanyRegistryEntry,
  CompanyScale,
  StockItem,
} from "./finance-types";

const FIN_COMPANY_DETAIL_PREFIX = "fin:codetail:";
const companyDetailCache = new Map<string, CompanyDetailArchive>();

const VALID_SCALES = new Set<CompanyScale>(["individual", "micro", "medium", "large", "group"]);

// ── 留口子：上市 / 退市 / 破产事件钩子（未来扩展） ─────────────────────────────

export type CompanyLifecycleHook = (company: CompanyRegistryEntry) => void;
const lifecycleHooks: {
  listed: CompanyLifecycleHook[];
  delisted: CompanyLifecycleHook[];
  bankrupt: CompanyLifecycleHook[];
} = { listed: [], delisted: [], bankrupt: [] };

export function onCompanyListed(hook: CompanyLifecycleHook): () => void {
  lifecycleHooks.listed.push(hook);
  return () => {
    lifecycleHooks.listed = lifecycleHooks.listed.filter(h => h !== hook);
  };
}

export function onCompanyDelisted(hook: CompanyLifecycleHook): () => void {
  lifecycleHooks.delisted.push(hook);
  return () => {
    lifecycleHooks.delisted = lifecycleHooks.delisted.filter(h => h !== hook);
  };
}

export function onCompanyBankrupt(hook: CompanyLifecycleHook): () => void {
  lifecycleHooks.bankrupt.push(hook);
  return () => {
    lifecycleHooks.bankrupt = lifecycleHooks.bankrupt.filter(h => h !== hook);
  };
}

// ── 工具：同步锚点股入股票池 ─────────────────────────────

export function syncListedCompaniesToStockPool(): void {
  const registry = loadCompanyRegistry();
  const market = loadStockMarket();
  const listedCompanies = registry.companies.filter(c => c.isListed && c.stockCode);
  if (listedCompanies.length === 0) return;

  let changed = false;
  const stocks = [...market.stocks];
  const existingByCode = new Map(stocks.map(s => [s.code, s]));

  for (const co of listedCompanies) {
    const code = co.stockCode!;
    const exist = existingByCode.get(code);
    if (exist) {
      if (!exist.isAnchor || exist.companyId !== co.id || exist.ownerId !== co.ownerId) {
        exist.isAnchor = true;
        exist.companyId = co.id;
        exist.ownerId = co.ownerId;
        exist.ownerName = co.ownerName;
        exist.name = co.name;
        exist.industry = co.industry;
        changed = true;
      }
      continue;
    }

    const totalShares = co.totalShares || Math.max(10_000_000, Math.round(co.valuation / 25));
    const initPrice = Math.max(2, Number((co.valuation / totalShares).toFixed(2)));
    const history30: number[] = [];
    let p = initPrice * 0.96;
    for (let i = 0; i < 29; i += 1) {
      const d = (seededInt(`${code}:init:${i}`, -28, 30) / 1000) + 0.001;
      p = Math.max(1, Number((p * (1 + d)).toFixed(2)));
      history30.push(p);
    }
    history30.push(initPrice);

    const anchorStock: StockItem = {
      code,
      name: co.name,
      industry: co.industry,
      isAnchor: true,
      companyId: co.id,
      ownerId: co.ownerId,
      ownerName: co.ownerName,
      totalShares,
      price: initPrice,
      prevClose: history30[history30.length - 2] ?? initPrice,
      history30,
      trendBias: 0.001,
      heat: 75,
    };

    // 池子满了优先挤出最低热度且非锚点的路人股
    if (stocks.length >= market.maxPoolSize) {
      let dropIdx = -1;
      let lowestHeat = Infinity;
      for (let i = 0; i < stocks.length; i += 1) {
        if (!stocks[i].isAnchor && stocks[i].heat < lowestHeat) {
          lowestHeat = stocks[i].heat;
          dropIdx = i;
        }
      }
      if (dropIdx >= 0) {
        stocks.splice(dropIdx, 1);
      }
    }
    stocks.unshift(anchorStock);
    existingByCode.set(code, anchorStock);
    changed = true;
  }

  if (changed) {
    saveStockMarket({ ...market, stocks }, { immediate: true });
  }
}

// ── 注册公司（画像创建时由代码校验并写入） ─────────────────────────────

export type RegisterCompanyInput = {
  name: string;
  industry?: string;
  scale: CompanyScale;
  ownerId: string;
  ownerName: string;
  ownerStake?: number;
  valuation?: number;
  wantListed?: boolean;
  relatedCharacterId?: string;
};

function defaultValuationForScale(scale: CompanyScale, seed: string): number {
  switch (scale) {
    case "individual":
      return seededInt(seed, 80_000, 400_000);
    case "micro":
      return seededInt(seed, 500_000, 3_000_000);
    case "medium":
      return seededInt(seed, 5_000_000, 40_000_000);
    case "large":
      return seededInt(seed, 100_000_000, 800_000_000);
    case "group":
      return seededInt(seed, 1_000_000_000, 8_000_000_000);
  }
}

export function registerCompanyEntry(input: RegisterCompanyInput): {
  ok: boolean;
  company?: CompanyRegistryEntry;
  error?: string;
} {
  const cleanName = (input.name || "").trim().slice(0, 18);
  if (!cleanName) return { ok: false, error: "公司名称不能为空。" };

  const registry = loadCompanyRegistry();
  const market = loadStockMarket();
  const existingIdx = registry.companies.findIndex(
    c => c.name === cleanName && c.ownerId === input.ownerId,
  );
  if (existingIdx < 0 && registry.companies.length >= MAX_COMPANIES) {
    return { ok: false, error: `全局公司注册表已达上限（${MAX_COMPANIES} 家）。` };
  }

  const scale: CompanyScale = VALID_SCALES.has(input.scale) ? input.scale : "micro";
  const minScale = registry.listingMinScale || "large";
  // 严格上市门槛：只有规模 >= listingMinScale 才允许上市
  const canList = SCALE_ORDER[scale] >= SCALE_ORDER[minScale];
  const shouldList = canList && (input.wantListed ?? true);

  const usedCodes = new Set<string>([
    ...registry.companies.map(c => c.stockCode).filter((x): x is string => Boolean(x)),
    ...market.stocks.map(s => s.code),
  ]);

  const existing = existingIdx >= 0 ? registry.companies[existingIdx] : undefined;
  const stockCode = shouldList
    ? existing?.stockCode || generateUniqueStockCode(usedCodes, cleanName)
    : undefined;

  const valuation = Math.max(
    50_000,
    Math.round(input.valuation || existing?.valuation || defaultValuationForScale(scale, `${input.ownerId}:${cleanName}`)),
  );
  const totalShares = shouldList
    ? existing?.totalShares || Math.max(10_000_000, Math.round(valuation / seededInt(`${cleanName}:px`, 18, 65)))
    : undefined;

  const entry: CompanyRegistryEntry = {
    id: existing?.id || generateAccountRecordId("co"),
    name: cleanName,
    industry: (input.industry || "综合商业").trim().slice(0, 12),
    scale,
    ownerId: input.ownerId,
    ownerName: input.ownerName.trim().slice(0, 12),
    ownerStake: Number(clampNumber(input.ownerStake ?? existing?.ownerStake ?? 0.75, 0.01, 1, 0.75).toFixed(2)),
    valuation,
    isListed: shouldList,
    ...(stockCode ? { stockCode } : {}),
    ...(totalShares ? { totalShares } : {}),
    ...(input.relatedCharacterId || existing?.relatedCharacterId
      ? { relatedCharacterId: input.relatedCharacterId || existing?.relatedCharacterId }
      : {}),
  };

  const nextList = [...registry.companies];
  if (existingIdx >= 0) nextList[existingIdx] = entry;
  else nextList.unshift(entry);

  saveCompanyRegistry({ ...registry, companies: nextList }, { immediate: true });

  if (shouldList) {
    syncListedCompaniesToStockPool();
    if (!existing?.isListed) {
      emitFinanceDomainEvent("listed", {
        accountId: entry.ownerId.startsWith("npc:") ? undefined : entry.ownerId,
        summary: `${entry.name}（${SCALE_LABELS[entry.scale]}）已挂牌上市，代码 ${entry.stockCode}`,
        extra: { companyId: entry.id, stockCode: entry.stockCode },
      });
      lifecycleHooks.listed.forEach(h => {
        try {
          h(entry);
        } catch {
          // ignore
        }
      });
    }
  }

  if (!entry.ownerId.startsWith("npc:")) {
    syncAccountNonCashReferences(entry.ownerId);
  }
  return { ok: true, company: entry };
}

/** 每日惰性轻微更新非上市公司估值（上市公司市值直接跟随股价实时计算） */
export function driftPrivateCompanyValuations(todayIso: string): void {
  const registry = loadCompanyRegistry();
  let changed = false;
  const next = registry.companies.map(co => {
    if (co.isListed) {
      // 上市公司同步最新市值到 valuation 字段
      const market = loadStockMarket();
      const stock = market.stocks.find(s => s.code === co.stockCode);
      if (stock) {
        const cap = Math.round(stock.price * (stock.totalShares || co.totalShares || 10_000_000));
        if (cap > 0 && cap !== co.valuation) {
          changed = true;
          return { ...co, valuation: cap };
        }
      }
      return co;
    }
    const r = seededRandom(`co_drift:${co.id}:${todayIso}`);
    const pct = (r - 0.49) * 0.018; // 单日 -0.9% ~ +0.9% 小幅波动
    const nextVal = Math.max(50_000, Math.round(co.valuation * (1 + pct)));
    if (nextVal !== co.valuation) {
      changed = true;
      return { ...co, valuation: nextVal };
    }
    return co;
  });
  if (changed) {
    saveCompanyRegistry({ ...registry, companies: next });
  }
}

/** 修改全局上市门槛（代码校验生效） */
export function updateListingMinScale(minScale: CompanyScale): CompanyRegistryEntry[] {
  const registry = loadCompanyRegistry();
  const nextScale = VALID_SCALES.has(minScale) ? minScale : "large";
  const saved = saveCompanyRegistry(
    { ...registry, listingMinScale: nextScale },
    { immediate: true },
  );
  syncListedCompaniesToStockPool();
  return saved.companies;
}

/** 按需生成并缓存 NPC 的轻量公司实体（只在剧情需要或用户点开时调 AI） */
export async function getOrGenerateNpcCompany(
  npcName: string,
  hintContext?: string,
): Promise<{ ok: boolean; company?: CompanyRegistryEntry; cached: boolean; error?: string }> {
  const cleanNpc = npcName.trim().slice(0, 12);
  if (!cleanNpc) return { ok: false, cached: false, error: "NPC 名称不能为空。" };
  const ownerId = `npc:${cleanNpc}`;
  const registry = loadCompanyRegistry();
  const existing = registry.companies.find(c => c.ownerId === ownerId);
  if (existing) {
    return { ok: true, company: existing, cached: true };
  }

  const api = resolveFinanceApiConfig();
  if (!api) {
    const res = registerCompanyEntry({
      name: `${cleanNpc}商贸`,
      industry: "商业服务",
      scale: "medium",
      ownerId,
      ownerName: cleanNpc,
      ownerStake: 0.7,
      wantListed: false,
    });
    return { ok: res.ok, company: res.company, cached: false, error: res.error };
  }

  try {
    const { sendLLMRequest } = await import("./chat-engine");
    const raw = await sendLLMRequest(
      api,
      null,
      [
        {
          role: "system",
          content:
            '你是虚拟手机金融系统的公司档案生成器。为一个 NPC 生成一条轻量公司信息 JSON，字段：{"name":"公司名(<=16字)","industry":"行业(<=10字)","scale":"individual|micro|medium|large|group","ownerStake":0.6,"valuation":8000000}。只输出严格 JSON。',
        },
        {
          role: "user",
          content: `NPC 姓名：${cleanNpc}${hintContext ? `\n剧情线索：${hintContext.slice(0, 200)}` : ""}`,
        },
      ],
      [],
      { characterName: cleanNpc },
      { appId: "finance_npc_company", skipOutputRegex: true },
    );
    const cleaned = raw.replace(/^```(?:json)?\s*|\s*```$/gi, "").trim();
    const parsed = JSON.parse(jsonrepair(cleaned)) as Record<string, unknown>;
    const rawScale = String(parsed.scale || "medium") as CompanyScale;
    const res = registerCompanyEntry({
      name: String(parsed.name || `${cleanNpc}实业`),
      industry: String(parsed.industry || "综合商业"),
      scale: VALID_SCALES.has(rawScale) ? rawScale : "medium",
      ownerId,
      ownerName: cleanNpc,
      ownerStake: Number(parsed.ownerStake) || 0.7,
      valuation: toPositiveInt(parsed.valuation) || undefined,
    });
    return { ok: res.ok, company: res.company, cached: false, error: res.error };
  } catch (err) {
    const res = registerCompanyEntry({
      name: `${cleanNpc}实业`,
      industry: "综合商业",
      scale: "medium",
      ownerId,
      ownerName: cleanNpc,
      ownerStake: 0.7,
      wantListed: false,
    });
    return {
      ok: res.ok,
      company: res.company,
      cached: false,
      error: err instanceof Error ? err.message : undefined,
    };
  }
}

/**
 * 老板减持自家公司股权（走提议 + 代码校验；抵押期间禁止减持！）
 * @param reduceRatio 本次减持占公司总股本比例（例如 0.05 表示减持 5%，必须严格小于当前持股且单次 ≤ 20%）
 */
export function reduceOwnerCompanyStake(params: {
  accountId: string;
  companyId: string;
  reduceRatio: number;
  note?: string;
}): { ok: boolean; proceeds?: number; remainingStake?: number; error?: string } {
  const registry = loadCompanyRegistry();
  const idx = registry.companies.findIndex(c => c.id === params.companyId);
  if (idx < 0) return { ok: false, error: "未在注册表找到该公司。" };
  const co = registry.companies[idx];
  if (co.ownerId !== params.accountId) {
    return { ok: false, error: "仅公司老板本人可发起减持。" };
  }

  // 检查是否已抵押（抵押中的股权绝不能减持！）
  const hot = loadAccountHot(params.accountId);
  const refAssetId = `ref_co_${co.id}`;
  const equityAsset = hot?.nonCash.find(a => a.id === refAssetId || (a.refType === "company_equity" && a.refId === co.id));
  if (equityAsset?.pledgedByContractId) {
    return { ok: false, error: `「${co.name}」股权正在抵押贷款中，抵押期间禁止减持。` };
  }

  const ratio = Number(clampNumber(params.reduceRatio, 0.01, 0.2, 0).toFixed(2));
  if (ratio <= 0 || ratio >= co.ownerStake) {
    return { ok: false, error: "减持比例不合理（单次须在 1%~20% 且不能超过当前持股）。" };
  }

  let marketCap = co.valuation;
  if (co.isListed && co.stockCode) {
    const stock = loadStockMarket().stocks.find(s => s.code === co.stockCode);
    if (stock) {
      marketCap = Math.round(stock.price * (stock.totalShares || co.totalShares || 10_000_000));
    }
  }
  // 减持按 98% 大宗折价变现为现金
  const proceeds = Math.max(1, Math.round(marketCap * ratio * 0.98));
  const nextStake = Number(Math.max(0.01, co.ownerStake - ratio).toFixed(2));

  const nextCompanies = [...registry.companies];
  nextCompanies[idx] = { ...co, ownerStake: nextStake };
  saveCompanyRegistry({ ...registry, companies: nextCompanies }, { immediate: true });

  const earnRes = earn(params.accountId, {
    amount: proceeds,
    title: `减持${co.name}(${Math.round(ratio * 100)}%)`,
    category: "股权减持",
    source: "stock",
  });
  if (!earnRes.ok) {
    // 回滚持股
    nextCompanies[idx] = co;
    saveCompanyRegistry({ ...registry, companies: nextCompanies }, { immediate: true });
    return { ok: false, error: earnRes.error || "减持入账失败。" };
  }

  // 老板减持自家上市公司股票会带来轻微利空情绪（趋势轻微下修）
  if (co.isListed && co.stockCode) {
    const market = loadStockMarket();
    const sIdx = market.stocks.findIndex(s => s.code === co.stockCode);
    if (sIdx >= 0) {
      const target = market.stocks[sIdx];
      const nextStocks = [...market.stocks];
      nextStocks[sIdx] = {
        ...target,
        trendBias: Number(clampNumber(target.trendBias - 0.008, -0.03, 0.03, -0.005).toFixed(4)),
        heat: Math.min(100, target.heat + 12),
      };
      saveStockMarket({ ...market, stocks: nextStocks });
    }
  }

  syncAccountNonCashReferences(params.accountId);
  // 顺手确保账户热数据立刻刷新
  const latestHot = loadAccountHot(params.accountId);
  if (latestHot) saveAccountHot(latestHot, { immediate: true });
  emitFinanceDomainEvent("contract", {
    accountId: params.accountId,
    summary: `减持${co.name} ${Math.round(ratio * 100)}% 股权，套现 ¥${proceeds.toLocaleString("zh-CN")}`,
  });
  emitFinanceUpdated(params.accountId);
  return { ok: true, proceeds, remainingStake: nextStake };
}

// ── 公司永久详情页档案（角色 / 用户 / 附带 NPC 公司：永久保存，点击刷新先删除旧数据再重新生成） ─────────────────────────────

export function loadCompanyDetailArchive(companyId: string): CompanyDetailArchive | null {
  const cached = companyDetailCache.get(companyId);
  if (cached) return cached;
  if (typeof window === "undefined") return null;
  const raw = kvGet(FIN_COMPANY_DETAIL_PREFIX + companyId);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as CompanyDetailArchive;
    if (parsed && typeof parsed.companyId === "string" && typeof parsed.summary === "string") {
      companyDetailCache.set(companyId, parsed);
      return parsed;
    }
  } catch {
    // ignore
  }
  return null;
}

export function deleteCompanyDetailArchive(companyId: string): void {
  companyDetailCache.delete(companyId);
  if (typeof window !== "undefined") {
    kvRemove(FIN_COMPANY_DETAIL_PREFIX + companyId);
  }
}

function saveCompanyDetailArchive(archive: CompanyDetailArchive): CompanyDetailArchive {
  companyDetailCache.set(archive.companyId, archive);
  if (typeof window !== "undefined") {
    kvSet(FIN_COMPANY_DETAIL_PREFIX + archive.companyId, JSON.stringify(archive));
  }
  return archive;
}

/**
 * 读取或立刻调用金融独立 API 生成公司永久详情档案：
 * - forceRefresh = false：有缓存直接返回永久保存的详情；无缓存则立即调 API 生成并永久保存；
 * - forceRefresh = true：先彻底删除旧缓存数据，再重新调 API 生成覆盖保存。
 */
export async function loadOrGenerateCompanyDetail(
  companyId: string,
  forceRefresh = false,
): Promise<{ ok: boolean; detail?: CompanyDetailArchive; cached: boolean; error?: string }> {
  const registry = loadCompanyRegistry();
  const co = registry.companies.find(c => c.id === companyId);
  if (!co) return { ok: false, cached: false, error: "未在注册表中找到该公司。" };

  if (forceRefresh) {
    deleteCompanyDetailArchive(companyId);
  } else {
    const existing = loadCompanyDetailArchive(companyId);
    if (existing) {
      return { ok: true, detail: existing, cached: true };
    }
  }

  let liveCap = co.valuation;
  let stockLine = "未上市私营企业";
  if (co.isListed && co.stockCode) {
    const st = loadStockMarket().stocks.find(s => s.code === co.stockCode);
    if (st) {
      liveCap = Math.round(st.price * (st.totalShares || co.totalShares || 10_000_000));
      stockLine = `已上市（代码 ${co.stockCode}，当前股价 ¥${st.price.toFixed(2)}，总市值 ¥${liveCap.toLocaleString("zh-CN")}）`;
    } else {
      stockLine = `已上市（代码 ${co.stockCode}）`;
    }
  }

  // 关联角色设定信息（若为角色自有公司或角色附带的 NPC 公司）
  let charContext = "";
  const charAcctId = co.ownerId.startsWith("char:")
    ? co.ownerId
    : co.relatedCharacterId?.startsWith("char:")
      ? co.relatedCharacterId
      : "";
  if (charAcctId) {
    const charId = charAcctId.slice(5);
    const charObj = loadCharacters().find(c => c.id === charId);
    if (charObj) {
      const bio = [charObj.persona, charObj.description].filter(Boolean).join(" ").slice(0, 260);
      charContext = `\n关联角色设定（${charObj.name}）：${bio || "无补充描述"}`;
    }
  }

  const buildFallback = (): CompanyDetailArchive => ({
    companyId: co.id,
    summary: `${co.name}由${co.ownerName}控股（持股 ${Math.round(co.ownerStake * 100)}%），深耕${co.industry}领域，当前属于${SCALE_LABELS[co.scale]}企业。`,
    mainBusiness: `聚焦${co.industry}核心产品与高端服务布局，具备稳定的客户与供应链体系。`,
    financialStatus: `${stockLine}，整体估值约 ¥${liveCap.toLocaleString("zh-CN")}，现金流保持稳健。`,
    leadershipStyle: `${co.ownerName}主导战略决策，风格务实果断，注重核心业务壁垒。`,
    recentEvents: [
      `${co.name}完成阶段性业务复盘，${co.industry}主线保持稳定推进`,
      `核心团队持续扩充，行业合作伙伴关注其后续动向`,
    ],
    headquarters: "本市核心商务区",
    foundedYear: "近年成立",
    employeeScale: co.scale === "group" ? "数千人以上" : co.scale === "large" ? "500~2000人" : co.scale === "medium" ? "100~500人" : "数十人精干团队",
    generatedAt: new Date().toISOString(),
  });

  const api = resolveFinanceApiConfig();
  if (!api) {
    const saved = saveCompanyDetailArchive(buildFallback());
    return { ok: true, detail: saved, cached: false, error: "未配置可用金融 API，已生成基础档案。" };
  }

  try {
    const { sendLLMRequest } = await import("./chat-engine");
    const factPrompt = [
      `公司名称：${co.name}`,
      `所属行业：${co.industry}`,
      `企业规模：${SCALE_LABELS[co.scale]}`,
      `实控人/老板：${co.ownerName}（持股 ${Math.round(co.ownerStake * 100)}%）`,
      `资本与估值：${stockLine}，估值 ¥${liveCap.toLocaleString("zh-CN")}`,
      charContext,
    ].filter(Boolean).join("\n");

    const raw = await sendLLMRequest(
      api,
      null,
      [
        {
          role: "system",
          content: [
            "你是虚拟手机商业情报与企查查档案官。请根据给定真实公司数据与人物设定，生成一份详实、有都市写实感且与设定严丝合缝的公司详情档案 JSON。",
            '只输出严格 JSON：{"summary":"<=140字公司全景简介","mainBusiness":"<=120字核心业务与拳头产品","financialStatus":"<=100字经营与财务概况(贴合估值与规模)","leadershipStyle":"<=90字实控人/管理层风格","headquarters":"总部地点(<=18字)","foundedYear":"成立年份(如2018年)","employeeScale":"员工规模(如约800人)","recentEvents":["<=50字近期大事件1","<=50字近期大事件2","<=50字近期大事件3"]}',
          ].join("\n"),
        },
        { role: "user", content: factPrompt },
      ],
      [],
      { characterName: "商业档案" },
      { appId: "finance_company_detail", skipOutputRegex: true },
    );

    const cleaned = raw.replace(/^```(?:json)?\s*|\s*```$/gi, "").trim();
    const parsed = JSON.parse(jsonrepair(cleaned)) as Record<string, unknown>;
    const fb = buildFallback();
    const events = Array.isArray(parsed.recentEvents)
      ? parsed.recentEvents.map(x => String(x || "").trim().slice(0, 64)).filter(Boolean).slice(0, 4)
      : fb.recentEvents;

    const archive: CompanyDetailArchive = {
      companyId: co.id,
      summary: typeof parsed.summary === "string" && parsed.summary.trim() ? parsed.summary.trim().slice(0, 180) : fb.summary,
      mainBusiness: typeof parsed.mainBusiness === "string" && parsed.mainBusiness.trim() ? parsed.mainBusiness.trim().slice(0, 160) : fb.mainBusiness,
      financialStatus: typeof parsed.financialStatus === "string" && parsed.financialStatus.trim() ? parsed.financialStatus.trim().slice(0, 140) : fb.financialStatus,
      leadershipStyle: typeof parsed.leadershipStyle === "string" && parsed.leadershipStyle.trim() ? parsed.leadershipStyle.trim().slice(0, 120) : fb.leadershipStyle,
      recentEvents: events.length ? events : fb.recentEvents,
      headquarters: typeof parsed.headquarters === "string" && parsed.headquarters.trim() ? parsed.headquarters.trim().slice(0, 24) : fb.headquarters,
      foundedYear: typeof parsed.foundedYear === "string" && parsed.foundedYear.trim() ? parsed.foundedYear.trim().slice(0, 16) : fb.foundedYear,
      employeeScale: typeof parsed.employeeScale === "string" && parsed.employeeScale.trim() ? parsed.employeeScale.trim().slice(0, 20) : fb.employeeScale,
      generatedAt: new Date().toISOString(),
    };
    const saved = saveCompanyDetailArchive(archive);
    return { ok: true, detail: saved, cached: false };
  } catch (err) {
    return {
      ok: false,
      cached: false,
      error: err instanceof Error ? err.message : "生成公司详情失败",
    };
  }
}
