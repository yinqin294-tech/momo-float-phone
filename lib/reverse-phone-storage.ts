import { loadChatScope, resolveChatScopeUserIdentity, resolveStrictCharacterBoundUserId } from "./chat-scope-storage";
import { findChatAltAccount } from "./chat-alt-account-storage";
import { loadUserIdentities } from "./settings-storage";
import { kvGet, kvRemove, kvSet, kvKeysWithPrefix, kvUpdatePersisted, kvUpdatePersistedEntries, registerDynamicPrefix } from "./kv-db";
import { importShortMemories, persistShortMemoryChanges } from "./short-term-memory-records";
import { REVERSE_APPS, type BrowserEntry, type ReverseEvent, type ReverseOverride, type ReversePermissions, type ReverseScope, type ReverseSession, type ReverseSettings } from "./reverse-phone-types";

export const REVERSE_PREFIX = "ai_phone_reverse_v1:";
export const REVERSE_RECORDS_UPDATED_EVENT = "reverse-phone-records-updated";
function announceRecords() { if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(REVERSE_RECORDS_UPDATED_EVENT)); }
registerDynamicPrefix(REVERSE_PREFIX);
export const reverseId = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}_${Math.random().toString(36).slice(2)}`;
export function readReverseJson<T>(raw: string | null, fallback: T): T { try { return raw ? JSON.parse(raw) : fallback; } catch { return fallback; } }
export function buildReverseScopeForUser(identityId: string, chatAccountId: string | null = null): ReverseScope | null {
  const cleanId = identityId?.trim();
  if (!cleanId) return null;
  const identities = loadUserIdentities();
  const user = identities.find(item => item.id === cleanId);
  if (!user) return null;
  if (chatAccountId) {
    const alt = findChatAltAccount(chatAccountId);
    if (!alt || alt.deletedAt || alt.userIdentityId !== user.id) return null;
    return {
      userIdentityId: user.id,
      worldId: null,
      chatAccountId: alt.id,
      identityId: user.id,
      userName: alt.nickname || user.name || "用户",
      userAvatar: alt.avatarUrl || user.avatarUrl,
      key: JSON.stringify([alt.id, user.id]),
    };
  }
  return {
    userIdentityId: user.id,
    worldId: null,
    chatAccountId: null,
    identityId: user.id,
    userName: user.name || "用户",
    userAvatar: user.avatarUrl,
    key: JSON.stringify([null, user.id]),
  };
}
export function reverseScope(): ReverseScope {
  const scope = loadChatScope(), user = resolveChatScopeUserIdentity();
  return { ...scope, identityId: user?.id ?? null, userName: user?.name || "用户", userAvatar: user?.avatarUrl,
    key: JSON.stringify([scope.chatAccountId, user?.id ?? null]) };
}
export type ReverseCharacterBindingCheck = {
  ok: boolean;
  boundUserId: string | null;
  boundUserName?: string;
  reason?: string;
};

/**
 * 严格多用户绑定校验（前台与后台偷查 100% 统一铁律）：
 * - 校验所选角色是否通过 `resolveStrictCharacterBoundUserId(characterId, "checkphone")` 显式绑定到 `scope.identityId`；
 * - 绝不退化回默认用户，也绝不跨 `ownerUserId` 读取任何数据。
 */
export function checkReverseCharacterBinding(
  characterId: string | undefined | null,
  scope: ReverseScope,
): ReverseCharacterBindingCheck {
  if (!characterId) {
    return { ok: false, boundUserId: null, reason: "请先选择查岗角色。" };
  }
  if (!scope.identityId) {
    return { ok: false, boundUserId: null, reason: "当前未识别到活跃用户身份，无法启动查岗或访问小红书。" };
  }
  const boundUserId = resolveStrictCharacterBoundUserId(characterId, "checkphone");
  if (!boundUserId) {
    return {
      ok: false,
      boundUserId: null,
      reason: "该角色未绑定到当前用户，请先切回对应用户或在绑定设置中将角色绑定至当前用户。",
    };
  }
  if (boundUserId !== scope.identityId) {
    const boundUser = loadUserIdentities().find(item => item.id === boundUserId);
    const boundUserName = boundUser?.name || boundUserId;
    return {
      ok: false,
      boundUserId,
      boundUserName,
      reason: `该角色已绑定到「${boundUserName}」，与当前用户「${scope.userName}」不一致。请先切回对应用户或在绑定设置中修改。`,
    };
  }
  return { ok: true, boundUserId, boundUserName: scope.userName };
}

export function assertReverseScope(scope: ReverseScope, options?: { background?: boolean; characterId?: string; strictBinding?: boolean }) {
  if (options?.background) {
    if (!scope.identityId) throw new Error("未绑定目标用户身份，已停止本次后台查岗。");
    const exists = loadUserIdentities().some(item => item.id === scope.identityId);
    if (!exists) throw new Error("目标用户身份已不存在，已停止本次后台查岗。");
    if (options.characterId) {
      const boundId = resolveStrictCharacterBoundUserId(options.characterId, "checkphone");
      if (boundId !== scope.identityId) {
        throw new Error("角色绑定用户已变更，已停止本次后台查岗。");
      }
    }
    return;
  }
  if (reverseScope().key !== scope.key) throw new Error("当前用户或聊天账号已切换，已停止本次查岗。");
  if (options?.strictBinding && options.characterId) {
    const check = checkReverseCharacterBinding(options.characterId, scope);
    if (!check.ok) {
      throw new Error(check.reason || "该角色未绑定到当前用户，无法继续本次查岗。");
    }
  }
}
export function defaultReversePermissions(): ReversePermissions {
  return {
    modes: { chat: "open", mail: "open", xiaohongshu: "open", shopping: "open", wallet: "open", finance: "open", browser: "open", reading: "open", favorites: "open" },
    chat: { targets: null, reply: true, remark: true, assets: true, balance: true },
    mail: { reply: true },
    xiaohongshu: { editProfile: true, publishNote: true, comment: true, follow: true, message: true, dangerous: true },
    shopping: { cart: true, orders: true },
    wallet: { transfer: true },
    finance: { transfer: true },
    browser: { history: true, bookmarks: true },
  };
}
function settingsKey(scope: ReverseScope) { return REVERSE_PREFIX + "settings:" + scope.key; }
const recordObject = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
function normalizeOverride(input: unknown): ReverseOverride {
  const value = recordObject(input), result: ReverseOverride = {};
  for (const section of ["chat", "mail", "xiaohongshu", "shopping", "wallet", "finance", "browser", "modes", "automation"] as const) {
    const source = recordObject(value[section]), target: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(source)) {
      if (section === "modes") { if (key in REVERSE_APPS && ["open", "locked", "hidden"].includes(String(entry))) target[key] = entry; }
      else if (section === "chat" && key === "targets") { if (entry === null) target[key] = null; else if (Array.isArray(entry)) target[key] = [...new Set(entry.filter((id): id is string => typeof id === "string"))]; }
      else if (section === "automation") {
        if (["invitation", "proactive", "stealth"].includes(key) && typeof entry === "boolean") target[key] = entry;
        if (key === "timing" && ["fixed", "random"].includes(String(entry))) target[key] = entry;
        if (["intervalHours", "minGapHours", "weeklyLimit"].includes(key) && typeof entry === "number" && Number.isFinite(entry)) target[key] = entry;
        if (["startsAt", "endsAt"].includes(key) && typeof entry === "string" && (!entry || Number.isFinite(Date.parse(entry)))) target[key] = entry;
      } else {
        const keys = section === "chat"
          ? ["reply", "remark", "assets", "balance"]
          : section === "mail"
            ? ["reply"]
            : section === "xiaohongshu"
              ? ["editProfile", "publishNote", "comment", "follow", "message", "dangerous"]
              : section === "shopping"
                ? ["cart", "orders"]
                : section === "wallet" || section === "finance"
                  ? ["transfer"]
                  : ["history", "bookmarks"];
        if (keys.includes(key) && typeof entry === "boolean") target[key] = entry;
      }
    }
    if (Object.keys(target).length) Object.assign(result, { [section]: target });
  }
  return result;
}
function normalizeSettings(raw: string | null): ReverseSettings {
  const defaults = defaultReversePermissions(), data = recordObject(readReverseJson<unknown>(raw, {}));
  const unified = normalizeOverride(data.unified);
  const characters = Object.fromEntries(Object.entries(recordObject(data.characters)).map(([id, value]) => [id, normalizeOverride(value)]));
  const automation = normalizeOverride({automation: data.automation}).automation;
  return {
    automation: automation as ReverseSettings["automation"],
    unified: {
      modes: { ...defaults.modes, ...unified.modes },
      chat: { ...defaults.chat, ...unified.chat },
      mail: { ...defaults.mail, ...unified.mail },
      xiaohongshu: { ...defaults.xiaohongshu, ...unified.xiaohongshu },
      shopping: { ...defaults.shopping, ...unified.shopping },
      wallet: { ...defaults.wallet, ...unified.wallet },
      finance: { ...defaults.finance, ...unified.finance },
      browser: { ...defaults.browser, ...unified.browser },
    },
    characters,
    showTouch: data.showTouch !== false,
  };
}
export function loadReverseSettings(scope = reverseScope()): ReverseSettings { return normalizeSettings(kvGet(settingsKey(scope))); }
export function resolveReversePermissions(characterId: string, scope = reverseScope()): ReversePermissions {
  const settings = loadReverseSettings(scope), override = settings.characters[characterId] ?? {};
  return {
    modes: { ...settings.unified.modes, ...override.modes },
    chat: { ...settings.unified.chat, ...override.chat },
    mail: { ...settings.unified.mail, ...override.mail },
    xiaohongshu: { ...settings.unified.xiaohongshu, ...override.xiaohongshu },
    shopping: { ...settings.unified.shopping, ...override.shopping },
    wallet: { ...settings.unified.wallet, ...override.wallet },
    finance: { ...settings.unified.finance, ...override.finance },
    browser: { ...settings.unified.browser, ...override.browser },
  };
}
export async function updateReverseSettings(scope: ReverseScope, update: (settings: ReverseSettings) => ReverseSettings) {
  assertReverseScope(scope);
  await kvUpdatePersisted(settingsKey(scope), raw => {
    const next=update(normalizeSettings(raw));
    for(const options of [next.automation,...Object.values(next.characters).map(value=>({...next.automation,...value.automation}))])if(options?.startsAt&&options.endsAt&&Date.parse(options.endsAt)<=Date.parse(options.startsAt))throw new Error("授权结束时间必须晚于开始时间。");
    return JSON.stringify(next);
  });
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("reverse-phone-settings-updated"));
}
export function inheritReverseOption(override: ReverseOverride, section: keyof ReverseOverride, key: string, value: unknown): ReverseOverride {
  const next = structuredClone(override) as Record<string, Record<string, unknown>>;
  next[section] ??= {};
  if (value === undefined) delete next[section][key]; else next[section][key] = value;
  return next as ReverseOverride;
}
const browserKey = (scope: ReverseScope) => REVERSE_PREFIX + "browser:" + scope.key;
export function loadUserBrowser(scope = reverseScope()): BrowserEntry[] { return readReverseJson<BrowserEntry[]>(kvGet(browserKey(scope)), []); }
export async function saveUserBrowserEntry(scope: ReverseScope, entry: BrowserEntry, remove = false) {
  assertReverseScope(scope);
  await kvUpdatePersisted(browserKey(scope), raw => JSON.stringify([
    ...(remove ? [] : [{ ...entry, title: entry.title.trim(), updatedAt: new Date().toISOString() }]),
    ...readReverseJson<BrowserEntry[]>(raw, []).filter(item => item.id !== entry.id),
  ]));
}
const sessionKey = (id: string) => REVERSE_PREFIX + "session:" + id;
const replayKey = (id: string) => REVERSE_PREFIX + "replay:" + id;
const summaryKey = (id: string) => REVERSE_PREFIX + "summary:" + id;
type ReplayFrames = NonNullable<ReverseSession["replay"]>;
function withoutReplay(session: ReverseSession): ReverseSession {
  const {replay, ...record} = session;
  return {...record, replayFrameCount: replay?.length ?? record.replayFrameCount ?? 0};
}
function sessionSummary(session: ReverseSession): ReverseSession {
  const {characterAvatar: _avatar, ...record} = withoutReplay(session);
  const {userAvatar: _userAvatar, ...scope} = record.scope;
  return {...record, scope};
}
export function loadReverseSession(id: string, includeReplay = true): ReverseSession | null {
  const record = readReverseJson<ReverseSession | null>(kvGet(sessionKey(id)), null);
  if (!record || typeof record!=="object" || !record.scope || typeof record.scope.key!=="string" || !Array.isArray(record.tasks) || !Array.isArray(record.events)) return null;
  if (!includeReplay) {
    const count = readReverseJson<ReverseSession | null>(kvGet(summaryKey(id)), null)?.replayFrameCount;
    return {...withoutReplay(record), ...(count !== undefined ? {replayFrameCount: count} : {})};
  }
  const frames = readReverseJson<ReplayFrames>(kvGet(replayKey(id)), []);
  return frames.length ? {...record, replay: frames, replayFrameCount: frames.length} : record;
}
export function loadReverseSessions(scope = reverseScope()) {
  return kvKeysWithPrefix(REVERSE_PREFIX + "session:").map(key => loadReverseSession(key.slice((REVERSE_PREFIX + "session:").length)))
    .filter((item): item is ReverseSession => !!item && item.scope.key === scope.key).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
/** List views never materialize replay HTML or embedded image data. Legacy records are indexed one at a time. */
export function loadReverseSessionSummaries(scope = reverseScope()): ReverseSession[] {
  const result: ReverseSession[] = [];
  for (const key of kvKeysWithPrefix(REVERSE_PREFIX + "session:")) {
    const id = key.slice((REVERSE_PREFIX + "session:").length);
    let summary = readReverseJson<ReverseSession | null>(kvGet(summaryKey(id)), null);
    if (!summary) {
      const record = loadReverseSession(id, false);
      if (!record) continue;
      summary = sessionSummary(record);
      try { kvSet(summaryKey(id), JSON.stringify(summary)); } catch { /* The original record remains readable. */ }
    }
    if (summary?.scope?.key === scope.key && Array.isArray(summary.tasks) && Array.isArray(summary.events)) result.push(summary);
  }
  return result.sort((a,b) => b.updatedAt.localeCompare(a.updatedAt));
}
export async function saveReverseSession(session: ReverseSession) {
  let saved = withoutReplay({...session, updatedAt: new Date().toISOString()}), legacy: ReplayFrames = [];
  await kvUpdatePersistedEntries({
    [sessionKey(session.id)]: raw => {
      const previous = readReverseJson<ReverseSession | null>(raw, null);
      legacy = previous?.replay?.length ? previous.replay : session.replay ?? [];
      saved = {...saved, replayFrameCount: previous?.replayFrameCount ?? legacy.length};
      return JSON.stringify(saved);
    },
    [replayKey(session.id)]: raw => {
      // Pausing/opening settings only updates metadata; do not parse or copy large replay arrays.
      if (raw && !legacy.length) return raw;
      const stored = readReverseJson<ReplayFrames>(raw, []), frames = stored.length >= legacy.length ? stored : legacy;
      saved.replayFrameCount = frames.length;
      return JSON.stringify(frames);
    },
    [summaryKey(session.id)]: raw => {
      const previous = readReverseJson<ReverseSession | null>(raw, null);
      saved.replayFrameCount = Math.max(saved.replayFrameCount ?? 0, previous?.replayFrameCount ?? 0);
      return JSON.stringify(sessionSummary(saved));
    },
  });
  announceRecords();
}
// Receipts are stored separately: an in-flight runner cannot overwrite a viewed flag.
type ReverseReceipt = { viewed?: string; notified?: string };
const receiptKey = (record: ReverseSession) => REVERSE_PREFIX + "receipt:" + record.scope.key + ":" + record.id;
export const reverseRecordRevision = (record: ReverseSession) => JSON.stringify([record.events.length, record.events.at(-1)?.id ?? "", record.status]);
export function isReverseRecordUnread(record: ReverseSession) {
  return !!(record.events.length || (record.replayFrameCount || record.replay?.length)) && readReverseJson<ReverseReceipt>(kvGet(receiptKey(record)), {}).viewed !== reverseRecordRevision(record);
}
export function pendingStealthNotices(records: ReverseSession[], characterId: string) {
  return records.filter(record => record.characterId === characterId && record.origin === "stealth" && record.status !== "running" && isReverseRecordUnread(record)
    && readReverseJson<ReverseReceipt>(kvGet(receiptKey(record)), {}).notified !== reverseRecordRevision(record));
}
export async function markReverseRecordViewed(record: ReverseSession) {
  if (!record?.id || !record?.scope?.key) return;
  const revision = reverseRecordRevision(record);
  await kvUpdatePersisted(receiptKey(record), raw => {
    return JSON.stringify({ ...readReverseJson<ReverseReceipt>(raw, {}), viewed: revision, notified: revision });
  });
  announceRecords();
}
export async function acknowledgeReverseNotices(records: ReverseSession[]) {
  const valid = records.filter(record => Boolean(record?.id && record?.scope?.key));
  const updates = Object.fromEntries(valid.map(record => [receiptKey(record), (raw: string | null) => {
    return JSON.stringify({ ...readReverseJson<ReverseReceipt>(raw, {}), notified: reverseRecordRevision(record) });
  }]));
  if (valid.length) { await kvUpdatePersistedEntries(updates); announceRecords(); }
}
export async function appendReverseReplay(id: string, frame: NonNullable<ReverseSession["replay"]>[number]) {
  let record: ReverseSession | null = null, legacy: ReplayFrames = [];
  await kvUpdatePersistedEntries({
    [sessionKey(id)]: raw => {
      const previous = readReverseJson<ReverseSession | null>(raw, null);
      if (!previous) return raw ?? "null";
      legacy = previous.replay ?? []; record = withoutReplay(previous);
      return JSON.stringify(record);
    },
    [replayKey(id)]: raw => {
      if (!record) return raw ?? "[]";
      const stored = readReverseJson<ReplayFrames>(raw, []), frames = stored.length >= legacy.length ? stored : legacy;
      const previous = frames.at(-1), lastHtml = frames.slice().reverse().find(entry => entry.html)?.html;
      if (previous && lastHtml === frame.html && previous.speech === frame.speech && previous.loading === frame.loading && JSON.stringify(previous.touch) === JSON.stringify(frame.touch)) { record.replayFrameCount = frames.length; return JSON.stringify(frames); }
      let next = [...frames, {...frame, html: lastHtml === frame.html ? "" : frame.html}];
      // Keep sparse visual checkpoints under a fixed budget; all speech/actions remain in events.
      while(next.length>120||next.reduce((sum,item)=>sum+(item.html?.length??0),0)>1024*1024){
        if(next.length<3){next=next.map(item=>({...item,html:item.html&&item.html.length>512*1024?"":item.html}));break;}
        let carry="";
        next=next.flatMap((item,index)=>{if(item.html)carry=item.html;return index%2===0||index===next.length-1?[{...item,html:carry}]:[];});
      }
      record.replayFrameCount = next.length;
      return JSON.stringify(next);
    },
    [summaryKey(id)]: raw => record ? JSON.stringify(sessionSummary(record)) : raw ?? "null",
  });
}
export function reverseMemoryText(session: ReverseSession) {
  return `[查手机] ${session.origin === "stealth" ? `我在事先授权范围内自主偷偷查看了${session.scope.userName}的手机，这次不是用户主动邀请。` : session.origin === "dialogue" ? `我通过与${session.scope.userName}的对话进入并查看了手机。` : `我受邀查看了${session.scope.userName}的手机。`}\n` + session.events.map(event => event.text).join("\n");
}
let memoryWrites = Promise.resolve();
export function rememberReverseSession(session: ReverseSession) {
  const write = memoryWrites.then(async () => {
    if (!session.events.length) return;
    importShortMemories(session.characterId, [{ id: `reverse_phone_${session.id}`, sourceApp: "checkphone", sourceDetail: "checkphone", sourceLabel: "查手机",
      authorType: "character", memoryScope: "short", timestamp: session.createdAt, chatAccountId: session.scope.chatAccountId ?? undefined,
      userNickname: session.scope.userName, content: reverseMemoryText(session) }]);
    await persistShortMemoryChanges(session.characterId);
  });
  memoryWrites = write.catch(() => {}); return write;
}
export function appendReverseEvent(session: ReverseSession, kind: ReverseEvent["kind"], text: string, id = reverseId()): ReverseSession {
  if (session.events.some(event => event.id === id)) return session;
  return { ...session, events: [...session.events, { id, kind, text, at: new Date().toISOString() }] };
}
export function createReverseSession(character: { id: string; name: string; avatar?: string|null }, scope = reverseScope()): ReverseSession {
  const now = new Date().toISOString();
  return { id: reverseId(), characterId: character.id, characterName: character.name, characterAvatar: character.avatar??undefined, scope, status: "paused", createdAt: now, updatedAt: now,
    tasks: [{ id: reverseId(), kind: "desktop", state: "pending" }], events: [] };
}
export function allowedReverseApps(characterId: string, scope: ReverseScope) { const permissions = resolveReversePermissions(characterId, scope); return (Object.keys(REVERSE_APPS) as Array<keyof typeof REVERSE_APPS>).filter(app => permissions.modes[app] !== "hidden"); }

export function listAllReverseSessionIds(): string[] {
  const prefix = REVERSE_PREFIX + "session:";
  return kvKeysWithPrefix(prefix).map(key => key.slice(prefix.length)).filter(Boolean);
}

export function estimateReverseSessionBytes(id: string): number {
  let bytes = 0;
  for (const key of [sessionKey(id), replayKey(id), summaryKey(id)]) {
    const raw = kvGet(key);
    if (raw) bytes += raw.length * 2;
  }
  const suffix = ":" + id;
  for (const key of kvKeysWithPrefix(REVERSE_PREFIX + "receipt:")) {
    if (!key.endsWith(suffix)) continue;
    const raw = kvGet(key);
    if (raw) bytes += raw.length * 2;
  }
  return bytes;
}

/**
 * 删除单条反查手机（查岗）记录与回放帧；删除前先确保本次查岗内容已写入角色独立短期记忆，不丢失记忆。
 */
export async function deleteReverseSession(id: string): Promise<boolean> {
  if (!id) return false;
  const record = loadReverseSession(id, false);
  if (record && record.events.length > 0) {
    await rememberReverseSession(record).catch(() => undefined);
  }
  const existed = Boolean(kvGet(sessionKey(id)) || kvGet(replayKey(id)) || kvGet(summaryKey(id)));
  kvRemove(sessionKey(id));
  kvRemove(replayKey(id));
  kvRemove(summaryKey(id));
  const suffix = ":" + id;
  for (const key of kvKeysWithPrefix(REVERSE_PREFIX + "receipt:")) {
    if (key.endsWith(suffix)) kvRemove(key);
  }
  if (existed) announceRecords();
  return existed;
}
