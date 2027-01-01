"use client";
import { reverseAllowedFavorites, reverseFavoriteVisibleText, captureReverseFavorites } from "@/lib/reverse-favorites";
import { loadApiConfigs, loadBindingConfig, resolveBinding } from "@/lib/settings-storage";
import { hydrateKvDb } from "@/lib/kv-db";
import { useEffect, useRef, useState, type RefObject } from "react";
import { acquireReverseLease, reversePhoneBusy, resolveReverseAutomation, reverseAuthorizationActive, REVERSE_SETTINGS_EVENT } from "@/lib/reverse-phone-automation";
import { bgDelay, bgSetInterval } from "@/lib/bg-timer";
import { splitReverseReply } from "@/lib/reverse-phone-replies";
import { abortableDelay, isAbortError, throwIfAborted } from "@/lib/abort-utils";
import { loadCharacters } from "@/lib/character-storage";
import type { Character } from "@/lib/character-types";
import { hydrateChatStorage, loadChatMessages, loadChatSessions, pushChatMessage, updateMessageMediaData, getChatMessagePreview } from "@/lib/chat-storage";
import { CHAT_SCOPE_UPDATED_EVENT, resolveStrictCharacterBoundUserId } from "@/lib/chat-scope-storage";
import { chatDb } from "@/lib/chat-db";
import { hydrateReadingStorage, loadBooks } from "@/lib/reading-storage";
import { formatCnyInt } from "@/lib/account-storage";
import { executeReverseMailProxyReply, loadReverseCharacterFundsSummary, loadReverseShoppingViewForScope, loadReverseUserFinanceSummaryForScope, loadReverseUserMailSummaryForScope, recoverReversePayments, reverseAllowedSessions, reverseCharacterFunds, sendReverseMessage, renameReverseContact, transferReverseCharacterToUser, payReverseCart } from "@/lib/reverse-phone-actions";
import { MAX_REVERSE_XHS_WRITE_ACTIONS, executeReverseXhsAction, loadReverseUserXhsSummaryForScope, resolveControlledViewForXhsAction } from "@/lib/reverse-phone-xhs-actions";
import { requestReverseSection, requestReverseChat } from "@/lib/reverse-phone-engine";
import { allowedReverseApps, appendReverseEvent, assertReverseScope, checkReverseCharacterBinding, createReverseSession, loadReverseSession, loadReverseSessionSummaries, loadReverseSettings, loadUserBrowser, rememberReverseSession, resolveReversePermissions, reverseId, saveReverseSession } from "@/lib/reverse-phone-storage";
import { REVERSE_APPS, type ChatDecision, type ReverseApp, type ReverseChatControl, type ReverseResult, type ReverseScope, type ReverseSession, type ReverseTask } from "@/lib/reverse-phone-types";
import type { XhsControlledView } from "@/lib/xiaohongshu-perspective";
import { loadXhsCoreBucket } from "@/lib/xiaohongshu-v2-storage";

export type ReverseScreen = {
  app: "desktop" | ReverseApp;
  locked?: boolean;
  section?: string;
  itemId?: string;
  chat?: ReverseChatControl;
  mailDraft?: { body: string; typing?: boolean };
  xhsView?: XhsControlledView;
};
type ReverseRunOptions = { background?: boolean; enforceStrictBinding?: boolean; invitationOnly?: boolean; autoContinue?: boolean; onAccepted?: (sessionId: string) => void };
export function useReversePhone(scope: ReverseScope, host: RefObject<HTMLDivElement | null>, initialCharacterId?: string, inviteSessionId?: string, resumeSessionId?: string, options: ReverseRunOptions = {}) {
  const delay = options.background ? bgDelay : abortableDelay;
  const [characterId, setCharacterId] = useState(initialCharacterId ?? loadCharacters()[0]?.id ?? "");
  const [session, setSession] = useState<ReverseSession | null>(() => resumeSessionId ? loadReverseSession(resumeSessionId, false) : null);
  const latest = useRef(session);
  const [screen, setScreen] = useState<ReverseScreen>({ app: "desktop" });
  const [running, setRunning] = useState(false), [loading, setLoading] = useState(""), [speech, setSpeech] = useState("");
  const [error, setError] = useState(""), [toast, setToast] = useState("");
  const [touch, setTouch] = useState({ x: 60, y: 120, visible: false, pressed: false });
  const controller = useRef<AbortController | null>(null), currentTask = useRef<ReverseTask | null>(null), busy = useRef(false);
  const interruption = useRef(0), preparing = useRef(false);
  const lifetime = useRef(true), farewell = useRef("");
  const isBackground = Boolean(options.background);
  useEffect(() => {
    lifetime.current = true;
    const changed = () => {
      // 后台自主偷查已锁定角色绑定用户，不受前台全局切号干扰
      if (isBackground) return;
      controller.current?.abort();
      setRunning(false);
      setError("用户身份或聊天账号已切换，请重新进入我的手机。");
    };
    const checkBindingChange = () => {
      if (!isBackground) return;
      const cid = latest.current?.characterId ?? characterId;
      if (!cid || !scope.identityId) return;
      if (resolveStrictCharacterBoundUserId(cid, "checkphone") !== scope.identityId) {
        controller.current?.abort();
      }
    };
    window.addEventListener(CHAT_SCOPE_UPDATED_EVENT, changed);
    window.addEventListener("settings-bindings-updated", checkBindingChange);
    window.addEventListener("user-identities-updated", checkBindingChange);
    return () => {
      lifetime.current = false;
      controller.current?.abort();
      window.removeEventListener(CHAT_SCOPE_UPDATED_EVENT, changed);
      window.removeEventListener("settings-bindings-updated", checkBindingChange);
      window.removeEventListener("user-identities-updated", checkBindingChange);
    };
  }, [isBackground, characterId, scope.identityId]);
  useEffect(() => {
    const check = () => { const record=latest.current;if(record?.origin==="stealth"&&!reverseAuthorizationActive(resolveReverseAutomation(record.characterId,scope),Date.now()))controller.current?.abort(); };
    window.addEventListener(REVERSE_SETTINGS_EVENT,check);const cancel=bgSetInterval(check,15000);
    return()=>{window.removeEventListener(REVERSE_SETTINGS_EVENT,check);cancel();};
  },[scope.key]);
  async function persist(value: ReverseSession, remember = false) {
    latest.current = value; if (lifetime.current) setSession(value);
    await saveReverseSession(value);
    if (remember) await rememberReverseSession(value);
  }
  async function event(kind: "view" | "speech" | "action" | "control", text: string, id?: string) {
    if (latest.current) await persist(appendReverseEvent(latest.current, kind, text, id), true);
  }
  function actor() { const character = loadCharacters().find(item => item.id === (latest.current?.characterId ?? characterId)); if (!character) throw new Error("请选择查岗角色。"); return character; }
  async function showSpeech(text: string | undefined, signal: AbortSignal, key: string) {
    if (!text?.trim()) return;
    throwIfAborted(signal); setLoading(""); setSpeech(text);
    await event("speech", `我说：“${text}”`, key);
    await delay(Math.max(1800, Math.min(9000, text.length * 105)), signal);
    setSpeech("");
  }
  const selector = (value: string) => value.replace(/["\\]/g, "\\$&");
  async function settle(signal: AbortSignal) { await delay(180, signal); }
  async function tapPoint(nx: number, ny: number, signal: AbortSignal) {
    throwIfAborted(signal);
    const container = host.current;
    if (!container) return;
    const width = container.clientWidth || container.getBoundingClientRect().width || 360;
    const height = container.clientHeight || container.getBoundingClientRect().height || 640;
    const x = Math.max(18, Math.min(width - 18, width * nx));
    const y = Math.max(18, Math.min(height - 18, height * ny));
    setTouch({ x, y, visible: true, pressed: false });
    await delay(320, signal);
    setTouch({ x, y, visible: true, pressed: true });
    await delay(170, signal);
    setTouch({ x, y, visible: true, pressed: false });
    await delay(130, signal);
  }
  async function tap(target: string, signal: AbortSignal, sessionTarget = false): Promise<boolean> {
    throwIfAborted(signal);
    const element = host.current?.querySelector<HTMLElement>(sessionTarget ? `[data-reverse-session="${selector(target)}"]` : `[data-rp-target="${selector(target)}"], [data-reverse-target="${selector(target)}"]`);
    if (!element) return false;
    const parent = host.current!.getBoundingClientRect();
    let rect = element.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    if (rect.top < parent.top + 60 || rect.bottom > parent.bottom - 90) {
      setTouch({ x: parent.width * .64, y: parent.height * .66, visible: true, pressed: true });
      element.scrollIntoView({ block: "center", behavior: "smooth" });
      setTouch({ x: parent.width * .64, y: parent.height * .35, visible: true, pressed: true });
      await delay(460, signal); rect = element.getBoundingClientRect();
    }
    const scaleX = (host.current?.clientWidth || parent.width) / (parent.width || 1);
    const scaleY = (host.current?.clientHeight || parent.height) / (parent.height || 1);
    const x = Math.max(18, Math.min((host.current?.clientWidth || parent.width) - 18, (rect.left - parent.left + rect.width / 2) * scaleX));
    const y = Math.max(18, Math.min((host.current?.clientHeight || parent.height) - 18, (rect.top - parent.top + rect.height / 2) * scaleY));
    setTouch({ x, y, visible: true, pressed: false });
    await delay(340, signal); setTouch(value => ({ ...value, pressed: true }));
    await delay(170, signal); setTouch(value => ({ ...value, pressed: false }));
    await delay(120, signal);
    return true;
  }
  async function tapOrPoint(target: string, fallback: { x: number; y: number }, signal: AbortSignal) {
    const hit = await tap(target, signal);
    if (!hit) await tapPoint(fallback.x, fallback.y, signal);
  }
  function findScrollableContainer(preferredSelector?: string): HTMLElement | null {
    const root = host.current?.querySelector<HTMLElement>(".rp-phone-content");
    if (!root) return null;
    if (preferredSelector) {
      const candidates = [...root.querySelectorAll<HTMLElement>(preferredSelector)];
      const scrollable = candidates.find(el => el.clientHeight > 60 && el.scrollHeight > el.clientHeight + 16);
      if (scrollable) return scrollable;
      if (candidates[0]) return candidates[0];
    }
    let best: HTMLElement | null = null;
    let bestOverflow = 16;
    for (const el of root.querySelectorAll<HTMLElement>("*")) {
      const overflow = el.scrollHeight - el.clientHeight;
      if (el.clientHeight < 100 || overflow <= bestOverflow) continue;
      const style = window.getComputedStyle(el);
      if (style.overflowY === "auto" || style.overflowY === "scroll") {
        best = el;
        bestOverflow = overflow;
      }
    }
    return best;
  }
  async function browseScroll(
    preferredSelector: string | undefined,
    signal: AbortSignal,
    options: { steps?: number; stepRatio?: number; returnTop?: boolean; xRatio?: number } = {},
  ) {
    throwIfAborted(signal);
    const container = host.current;
    if (!container) return;
    const width = container.clientWidth || container.getBoundingClientRect().width || 360;
    const height = container.clientHeight || container.getBoundingClientRect().height || 640;
    const scrollEl = findScrollableContainer(preferredSelector);
    const steps = Math.max(1, options.steps ?? 2);
    const ratio = options.stepRatio ?? 0.58;
    const x = width * (options.xRatio ?? 0.72);
    if (!scrollEl || scrollEl.scrollHeight <= scrollEl.clientHeight + 24) {
      // 页面内容不足一屏时，也做一次轻微的浏览停顿滑动手势，保证有真实触点与翻看节奏
      setTouch({ x, y: height * 0.62, visible: true, pressed: true });
      await delay(140, signal);
      setTouch({ x, y: height * 0.44, visible: true, pressed: true });
      await delay(360, signal);
      setTouch(value => ({ ...value, visible: false, pressed: false }));
      return;
    }
    const maxTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
    const delta = Math.max(120, Math.round(scrollEl.clientHeight * ratio));
    for (let i = 0; i < steps; i++) {
      throwIfAborted(signal);
      const nextTop = Math.min(maxTop, scrollEl.scrollTop + delta);
      if (nextTop <= scrollEl.scrollTop + 4) break;
      setTouch({ x, y: height * 0.68, visible: true, pressed: true });
      await delay(110, signal);
      scrollEl.scrollTo({ top: nextTop, behavior: "smooth" });
      setTouch({ x, y: height * 0.34, visible: true, pressed: true });
      await delay(460, signal);
      setTouch(value => ({ ...value, pressed: false }));
      await delay(240, signal);
    }
    if (options.returnTop && scrollEl.scrollTop > 20) {
      throwIfAborted(signal);
      setTouch({ x, y: height * 0.34, visible: true, pressed: true });
      await delay(110, signal);
      scrollEl.scrollTo({ top: 0, behavior: "smooth" });
      setTouch({ x, y: height * 0.68, visible: true, pressed: true });
      await delay(440, signal);
    }
    setTouch(value => ({ ...value, visible: false, pressed: false }));
  }
  async function thinkBrief(label: string, signal: AbortSignal, ms = 680) {
    throwIfAborted(signal);
    setSpeech("");
    setLoading(label);
    setTouch(value => ({ ...value, visible: false, pressed: false }));
    await delay(ms, signal);
  }
  async function scrollChat(messageIds: string[], signal: AbortSignal) {
    const scroll = host.current?.querySelector<HTMLElement>('[data-reverse-chat-scroll]');
    if (!scroll || !messageIds.length) return;
    const first = host.current?.querySelector<HTMLElement>(`[id="message-${selector(messageIds[0])}"]`);
    if (first) { first.scrollIntoView({ block: "start", behavior: "smooth" }); await delay(450, signal); }
    const end = scroll.scrollHeight - scroll.clientHeight;
    const start = scroll.scrollTop;
    for (let position = start; position < end; position += Math.max(80, scroll.clientHeight * .7)) {
      throwIfAborted(signal);
      const rect = host.current!.getBoundingClientRect();
      setTouch({ x: rect.width * .76, y: rect.height * .6, visible: true, pressed: true });
      scroll.scrollTo({ top: Math.min(end, position + Math.max(80, scroll.clientHeight * .7)), behavior: "smooth" });
      setTouch({ x: rect.width * .76, y: rect.height * .35, visible: true, pressed: true });
      await delay(480, signal);
    }
    setTouch(value => ({ ...value, visible: false, pressed: false }));
  }
  async function taskState(id: string, state: ReverseTask["state"], result?: ReverseResult | ChatDecision) {
    const value = latest.current!;
    await persist({ ...value, tasks: value.tasks.map(task => task.id === id ? { ...task, state, ...(result ? { result } : {}) } : task) });
  }
  function permissions() { return resolveReversePermissions(actor().id, scope); }
  async function section(character: Character, task: ReverseTask, kind: string, data: unknown, signal: AbortSignal, screenshot?: string) {
    if (task.result) return task.result as ReverseResult;
    setLoading("Ta正在查看…"); setSpeech(""); setTouch(value => ({ ...value, visible: false }));
    const result = await requestReverseSection(character, scope, kind, data, signal, { origin: latest.current?.origin, screenshot, background: isBackground });
    await taskState(task.id, "pending", result);
    if (result.farewell) farewell.current = result.farewell;
    return result;
  }
  async function visibleSessions(signal: AbortSignal) {
    const allowed = reverseAllowedSessions(actor().id, scope);
    for (let attempt = 0; attempt < 15; attempt++) {
      throwIfAborted(signal);
      const bounds = host.current?.querySelector('.chat-main-content')?.getBoundingClientRect();
      const rows = host.current?.querySelectorAll<HTMLElement>('[data-reverse-session]');
      if (bounds && rows?.length) {
        const ids = [...rows].filter(row => { const rect = row.getBoundingClientRect(); return rect.width > 0 && rect.height > 0 && rect.top >= bounds.top && rect.bottom <= bounds.bottom; }).map(row => row.dataset.reverseSession);
        const byId = new Map(allowed.map(item => [item.id, item]));
        return ids.flatMap(id => { const item = id ? byId.get(id) : undefined; return item ? [item] : []; });
      }
      if (!loadChatSessions().length) return [];
      await delay(120, signal);
    }
    return [];
  }
  async function favoritePage(signal: AbortSignal) {
    for (let attempt=0;attempt<40;attempt++) {
      throwIfAborted(signal);
      const root=host.current?.querySelector<HTMLElement>('[data-reverse-favorites][data-rp-favorites-ready="true"]');
      if(root)return root;
      await delay(100,signal);
    }
    throw new Error("收藏页面加载失败，请重试。");
  }
  async function favoriteSnapshot(signal: AbortSignal) {
    const root=await favoritePage(signal);
    for(let attempt=0;attempt<80&&root.querySelector('[data-rp-image-state="loading"]');attempt++)await delay(100,signal);
    const verify=async()=>{
      const allowed=await reverseAllowedFavorites(actor().id,scope,{background:isBackground});
      const ids=[...root.querySelectorAll<HTMLElement>('[data-rp-favorite], [data-rp-favorite-detail]')].map(node=>node.dataset.rpFavorite??node.dataset.rpFavoriteDetail);
      if(ids.some(id=>!allowed.some(item=>item.id===id)))throw new Error("收藏或授权范围已变更，请刷新当前页面后重试。");
    };
    await verify();
    const config=loadApiConfigs().find(item=>item.id===resolveBinding(loadBindingConfig(),actor().id,"checkphone").apiConfigId);
    let screenshot:string|undefined;
    let imageStatus=root.querySelector("[data-rp-image-state]")?"图片暂未载入或无法读取，未识别":"本页面没有图片";
    if(root.querySelector("img")) {
      if(config?.enableImageRecognition) {
        try { screenshot=await captureReverseFavorites(root,signal); imageStatus="已附当前页面真实截图，仅识别截图可见部分"; }
        catch(cause){throwIfAborted(signal);imageStatus="当前页面截图失败，图片未识别";setToast(imageStatus);}
      } else { imageStatus="当前绑定API未开启识图，图片未识别";setToast(imageStatus); }
    }
    throwIfAborted(signal); assertReverseScope(scope, { background: isBackground, characterId: actor().id });
    if(permissions().modes.favorites!=="open")throw new Error("收藏查看权限已关闭。");
    await verify();
    return {root,screenshot,text:reverseFavoriteVisibleText(root),imageStatus};
  }
  async function clickFavorite(target:string,signal:AbortSignal) {
    throwIfAborted(signal);if(permissions().modes.favorites!=="open")throw new Error("收藏查看权限已关闭。");
    const node=host.current?.querySelector<HTMLButtonElement>(`[data-rp-target="${selector(target)}"]`);
    if(!node||node.disabled)return false;
    await tap(target,signal);throwIfAborted(signal);node.click();await settle(signal);return true;
  }
  async function playTask(task: ReverseTask, signal: AbortSignal) {
    const character = actor(), p = permissions();
    assertReverseScope(scope, { background: isBackground, characterId: character.id, strictBinding: Boolean(options.enforceStrictBinding) }); throwIfAborted(signal);
    if(latest.current?.origin==="stealth"&&!reverseAuthorizationActive(resolveReverseAutomation(character.id,scope),Date.now()))throw new Error("自主查岗授权已关闭或到期。");
    currentTask.current = task;
    if (task.kind !== "desktop" && task.app && p.modes[task.app] === "hidden") { await taskState(task.id, "skipped"); return; }
    if (task.kind === "app") { setScreen({ app: "desktop" }); await settle(signal); }
    if (task.kind === "desktop") {
      setScreen({ app: "desktop" }); await settle(signal);
      const bindingCheck = checkReverseCharacterBinding(character.id, scope);
      const boundXhsRegistered = Boolean(bindingCheck.ok && bindingCheck.boundUserId && loadXhsCoreBucket(bindingCheck.boundUserId).registered);
      const apps = allowedReverseApps(character.id, scope).filter(app => {
        if (app !== "xiaohongshu") return true;
        if (p.modes.xiaohongshu === "locked") return true;
        return bindingCheck.ok && boundXhsRegistered;
      });
      await event("view", `我看到了${scope.userName}的手机桌面。`, `${task.id}:view`);
      const result = await section(character, task, "desktop", { 用户: scope.userName, 应用: apps.map(id => ({ id, name: REVERSE_APPS[id] })) }, signal);
      await showSpeech(result.reaction, signal, `${task.id}:speech`);
      const order = [...new Set([...(result.order ?? []).filter(app => apps.includes(app)), ...apps])];
      const queued = order.map(app => ({ id: `${task.id}:app:${app}`, kind: "app" as const, app, state: "pending" as const }));
      await persist({ ...latest.current!, tasks: [...latest.current!.tasks, ...queued.filter(item => !latest.current!.tasks.some(existing => existing.id === item.id))] });
    } else if (task.app && p.modes[task.app] === "locked") {
      await tap(`app:${task.app}`, signal); setScreen({ app: task.app, locked: true }); await settle(signal);
      await event("view", `我点开${REVERSE_APPS[task.app]}，看到“该APP已被用户隐私锁定”，没有读取其中内容。`, `${task.id}:view`);
      const result = await section(character, task, "locked", { 应用: REVERSE_APPS[task.app], 提示: "该APP已被用户隐私锁定" }, signal);
      await showSpeech(result.reaction, signal, `${task.id}:speech`);
    } else if (task.app === "favorites") {
      setScreen({app:"favorites"});await settle(signal);
      if(task.kind === "favorite") {
        const permitted=(await reverseAllowedFavorites(character.id,scope,{background:isBackground})).find(item=>item.id===task.targetId);
        if(!permitted){await taskState(task.id,"skipped");return;}
        await favoritePage(signal);
        if(task.favoriteNavigation)await clickFavorite(task.favoriteNavigation,signal);
        if(!await clickFavorite(`favorite:${permitted.id}`,signal)){await taskState(task.id,"skipped");return;}
        let snapshot=await favoriteSnapshot(signal);
        await event("view",`我打开了收藏“${permitted.title}”的当前详情：${snapshot.text}。${snapshot.imageStatus}。`,`${task.id}:view`);
        const result=await section(character,task,"favorite_detail",{当前可见文字:snapshot.text,图片读取:snapshot.imageStatus},signal,snapshot.screenshot);
        snapshot.screenshot=undefined;
        await showSpeech(result.reaction,signal,`${task.id}:speech`);
        const step=result.steps?.find(step=>["favorites:expand","favorites:next-entry"].includes(step.target));
        if(step&&await clickFavorite(step.target,signal)) {
          snapshot=await favoriteSnapshot(signal);
          await event("view",`我${step.target.endsWith("expand")?"展开了当前条目":"翻到下一条"}，实际可见内容：${snapshot.text}。${snapshot.imageStatus}。`,`${task.id}:expanded`);
          const response=result.expanded??await requestReverseSection(character,scope,"favorite_detail",{当前可见文字:snapshot.text,图片读取:snapshot.imageStatus,操作上限:"已达到，仅回应，不再操作"},signal,{origin:latest.current?.origin,screenshot:snapshot.screenshot,background:isBackground});
          snapshot.screenshot=undefined;
          await taskState(task.id,"pending",{...result,expanded:response});await showSpeech(response.reaction,signal,`${task.id}:expanded:speech`);
        }
        await clickFavorite("favorites:back",signal);
      } else {
        await tap("app:favorites",signal);
        let snapshot=await favoriteSnapshot(signal);
        const currentIds=async()=>{
          const allowed=await reverseAllowedFavorites(character.id,scope,{background:isBackground});
          const clip=snapshot.root.querySelector('[data-rp-favorites-scroll]')!.getBoundingClientRect();
          return [...snapshot.root.querySelectorAll<HTMLElement>('[data-rp-favorite]')].filter(node=>{const rect=node.getBoundingClientRect();return rect.width>0&&rect.top>=clip.top&&rect.bottom<=clip.bottom;}).map(node=>node.dataset.rpFavorite!).filter(id=>allowed.some(item=>item.id===id));
        };
        let visible=await currentIds();
        await event("view",`我浏览了收藏当前一屏的缩略图和摘要：${snapshot.text}。尚未打开详情。${snapshot.imageStatus}。`,`${task.id}:view`);
        const result=await section(character,task,"favorites",{当前可见文字:snapshot.text,可打开收藏ID:visible,图片读取:snapshot.imageStatus,翻页筛选上限:1},signal,snapshot.screenshot);
        snapshot.screenshot=undefined;
        await showSpeech(result.reaction,signal,`${task.id}:speech`);
        const navigation=result.steps?.find(step=>["favorites:tab:images","favorites:tab:text","favorites:next-page"].includes(step.target))?.target;
        let chosen=result;
        if(navigation&&await clickFavorite(navigation,signal)) {
          snapshot=await favoriteSnapshot(signal);visible=await currentIds();
          await event("view",`我${navigation.endsWith("next-page")?"翻了一页":"切换了收藏分类"}，实际看到当前一屏：${snapshot.text}。尚未打开详情。`,`${task.id}:navigation`);
          chosen=result.navigation??await requestReverseSection(character,scope,"favorites",{当前可见文字:snapshot.text,可打开收藏ID:visible,图片读取:snapshot.imageStatus,翻页筛选上限:0},signal,{origin:latest.current?.origin,screenshot:snapshot.screenshot,background:isBackground});
          snapshot.screenshot=undefined;await taskState(task.id,"pending",{...result,navigation:chosen});await showSpeech(chosen.reaction,signal,`${task.id}:navigation:speech`);
        }
        const ids=[...new Set(chosen.sessions??[])].filter(id=>visible.includes(id)).slice(0,3);
        const tasks=[...latest.current!.tasks],index=tasks.findIndex(item=>item.id===task.id);
        const next:ReverseTask[]=ids.map(id=>({id:`${task.id}:favorite:${id}`,kind:"favorite",app:"favorites",favoriteNavigation:navigation,targetId:id,state:"pending"}));
        tasks.splice(index+1,0,...next.filter(item=>!tasks.some(old=>old.id===item.id)));await persist({...latest.current!,tasks});
      }
    } else if (task.kind === "conversation") {
      const target = reverseAllowedSessions(character.id, scope).find(item => item.id === task.targetId);
      if (!target) { await taskState(task.id, "skipped"); return; }
      setScreen({ app: "chat", chat: { page: "messages" } }); await settle(signal); await tap(target.id, signal, true);
      setScreen({ app: "chat", chat: { page: "messages", sessionId: target.id } }); await delay(350, signal);
      const messages = loadChatMessages(target.id).filter(message => ["user", "assistant"].includes(message.role) && !message.isRetracted && !["tool_call", "tool_result", "memory_write_request"].includes(message.mediaType ?? "")).slice(-20);
      const peer = loadCharacters().find(item => item.id === target.contactId)!;
      await scrollChat(messages.map(message => message.id), signal);
      await event("view", `我查看了${scope.userName}与${peer.name}的最近${messages.length}条聊天：\n${messages.map(message => `${message.senderName || (message.role === "user" ? scope.userName : peer.name)}：${getChatMessagePreview(message).slice(0, 2000)}`).join("\n")}`, `${task.id}:view`);
      setLoading("Ta正在查看…"); setSpeech("");
      let decision = task.result as ChatDecision | undefined;
      if (!decision) {
        decision = await requestReverseChat(character, scope, { 联系人: peer.name, 备注: target.alias || peer.name, 是否自己的会话: peer.id === character.id,
          权限: { 允许回复: p.chat.reply, 允许修改备注: p.chat.remark }, 最近20条: messages.map(message => ({ role: message.role, text: getChatMessagePreview(message).slice(0, 2000) })) }, signal,
        preview => { if (p.chat.reply && ["reply", "both"].includes(preview.action)) { setLoading(""); setScreen({ app: "chat", chat: { page: "messages", sessionId: target.id, draft: preview.reply, typing: true } }); } }, { origin: latest.current?.origin, background: isBackground });
        await taskState(task.id, "pending", decision);
      }
      const reply = ["reply", "both"].includes(decision.action), remark = ["remark", "both"].includes(decision.action);
      if ((reply && !permissions().chat.reply) || (remark && !permissions().chat.remark)) throw new Error("角色返回的操作超出当前权限，请重试或跳过。");
      if (!reply && !remark) await showSpeech(decision.reaction, signal, `${task.id}:speech`);
      if (reply) {
        const baseOperation=`${latest.current!.id}:${task.id}:reply`;
        const previous=loadChatMessages(target.id).find(message=>message.mediaData?.reversePhoneOperationId===baseOperation);
        const parts=previous?.content===decision.reply?[decision.reply]:splitReverseReply(decision.reply);
        for(const [index,text] of parts.entries()){
          throwIfAborted(signal);
          const operation=index===0?baseOperation:`${baseOperation}:${index}`;
          let message=loadChatMessages(target.id).find(item=>item.mediaData?.reversePhoneOperationId===operation);
          if(!message){
            setLoading("");setScreen({app:"chat",chat:{page:"messages",sessionId:target.id,draft:text,typing:true}});
            await delay(600,signal);await tap("send",signal);
            setScreen({app:"chat",chat:{page:"messages",sessionId:target.id,draft:text,sending:true}});
            message=await sendReverseMessage(character,scope,target.id,text,operation,isBackground);
          }
          await event("action",`我替${scope.userName}给${peer.name}发送了：“${message.content}”`,index===0?`${task.id}:reply`:`${task.id}:reply:${index}`);
          throwIfAborted(signal);setScreen({app:"chat",chat:{page:"messages",sessionId:target.id,draft:""}});await delay(450,signal);
        }
      }
      if (remark) {
        setLoading(`他正在修改你对${peer.name}的备注…`); await delay(900, signal);
        const alias = await renameReverseContact(character.id, scope, target.id, decision.remark, `${latest.current!.id}:${task.id}:remark`, isBackground);
        await event("action", `我把${scope.userName}给${peer.name}的备注改成了“${alias}”。`, `${task.id}:remark`);
        setLoading(""); setToast(`备注已修改为：${alias}`); await delay(800, signal); setToast("");
      }
      await tap("back", signal); setScreen({ app: "chat", chat: { page: "messages" } }); await settle(signal);
    } else if (task.kind === "assets") {
      if (!p.chat.assets) { await taskState(task.id, "skipped"); return; }
      setScreen({ app: "chat", chat: { page: "messages" } }); await settle(signal);
      await tap("profile", signal); setScreen({ app: "chat", chat: { page: "me" } }); await settle(signal);
      await tap("assets", signal); setScreen({ app: "chat", chat: { page: "wallet" } }); await settle(signal);
      const inspectedScope = latest.current?.scope ?? scope;
      const userFin = loadReverseUserFinanceSummaryForScope(inspectedScope);
      const charFunds = loadReverseCharacterFundsSummary(character.id, character.name);
      await event("view", `我查看了${inspectedScope.userName}的资产，钱包现金 ${formatCnyInt(userFin.cash)}，可见银行卡活期 ${formatCnyInt(userFin.visibleDemandTotal)}。`, `${task.id}:view`);
      const result = await section(character, task, "assets", {
        用户钱包现金: userFin.cash,
        用户可见银行卡: userFin.visibleCards.map(card => ({ 银行: card.bankName, 卡名: card.alias || card.cardLabel, 尾号: card.tail4, 活期余额: card.demandBalance })),
        我的钱包零钱: charFunds.walletCash,
        我的可用普通银行卡: charFunds.normalCards.map(card => ({ id: card.id, 卡名: card.alias || card.cardLabel, 尾号: card.tail4, 活期余额: card.demandBalance })),
        大额银行卡阈值: charFunds.largeTransferThreshold,
        允许转账: p.chat.balance,
      }, signal);
      const proposedAmount = result.transfer?.amount ?? (result.amount ? Math.round(result.amount) : 0);
      if (proposedAmount > 0) {
        if (!permissions().chat.balance) throw new Error("修改余额权限已关闭。");
        const channel = result.transfer?.channel ?? (proposedAmount > charFunds.largeTransferThreshold || charFunds.walletCash < proposedAmount ? "bank_card" : "wallet");
        const tr = await transferReverseCharacterToUser({
          character,
          scope: inspectedScope,
          channel,
          amount: proposedAmount,
          fromCardId: result.transfer?.fromCardId,
          note: result.transfer?.note || "查手机顺手转账",
          operationId: `${latest.current!.id}:${task.id}:topup`,
          source: "chat_assets",
          enforcePermission: true,
          background: isBackground,
        });
        if (tr.ok) {
          await event("action", tr.summaryText, `${latest.current!.id}:${task.id}:topup`);
        } else {
          await event("control", `我想给${inspectedScope.userName}转账 ${formatCnyInt(proposedAmount)}，但未成功：${tr.error || "余额不足"}。`, `${latest.current!.id}:${task.id}:topup_fail`);
        }
      }
      throwIfAborted(signal); await showSpeech(result.reaction, signal, `${task.id}:speech`);
    } else if (task.app === "chat") {
      await tap("app:chat", signal); setScreen({ app: "chat", chat: { page: "messages" } }); await settle(signal);
      const visible = await visibleSessions(signal);
      await event("view", `我查看了当前屏幕的聊天列表：${visible.map(item => item.alias || loadCharacters().find(character => character.id === item.contactId)?.name).join("、") || "没有允许查看的可见会话"}。`, `${task.id}:view`);
      const result = await section(character, task, "chat", { 当前屏幕会话: visible.map(item => ({ id: item.id, name: item.alias || loadCharacters().find(character => character.id === item.contactId)?.name, preview: item.lastMessagePreview })) }, signal);
      await showSpeech(result.reaction, signal, `${task.id}:speech`);
      const ids = [...new Set(result.sessions ?? [])].filter(id => visible.some(item => item.id === id));
      const next: ReverseTask[] = ids.map(targetId => ({ id: `${task.id}:conversation:${targetId}`, kind: "conversation", app: "chat", targetId, state: "pending" }));
      if (p.chat.assets) next.push({ id: `${task.id}:assets`, kind: "assets", app: "chat", state: "pending" });
      const tasks = [...latest.current!.tasks], index = tasks.findIndex(item => item.id === task.id);
      tasks.splice(index + 1, 0, ...next.filter(item => !tasks.some(existing => existing.id === item.id))); await persist({ ...latest.current!, tasks });
    } else if (task.app === "wallet" || task.app === "finance") {
      const app = task.app;
      await tapOrPoint(`app:${app}`, { x: 0.5, y: 0.45 }, signal);
      setScreen({ app, ...(app === "finance" ? { section: "bank" } : {}) });
      await delay(380, signal);
      await browseScroll(app === "wallet" ? '[data-rp-scroll="wallet"]' : '[data-rp-scroll="finance"]', signal, { steps: 2, returnTop: true });
      const inspectedScope = latest.current?.scope ?? scope;
      const userFin = loadReverseUserFinanceSummaryForScope(inspectedScope);
      const charFunds = loadReverseCharacterFundsSummary(character.id, character.name);
      const allowTransfer = app === "wallet" ? p.wallet.transfer : p.finance.transfer;
      if (app === "wallet") {
        await event(
          "view",
          `我打开了${inspectedScope.userName}的钱包：可用现金 ${formatCnyInt(userFin.cash)}，可见银行活期 ${formatCnyInt(userFin.visibleDemandTotal)}，最近账单 ${userFin.recentLedger.slice(0, 4).map(e => `${e.note}(${e.dir === "out" ? "-" : "+"}${formatCnyInt(e.amount)})`).join("、") || "暂无"}。`,
          `${task.id}:view`,
        );
      } else {
        await event(
          "view",
          `我打开了${inspectedScope.userName}的金融中心：可见银行卡 ${userFin.visibleCards.length} 张（活期共 ${formatCnyInt(userFin.visibleDemandTotal)}），在途定期存单 ${userFin.activeTerms.length} 笔（共 ${formatCnyInt(userFin.termTotal)}）。`,
          `${task.id}:view`,
        );
      }
      const data = {
        被查用户: inspectedScope.userName,
        用户钱包现金: userFin.cash,
        用户可见银行活期总额: userFin.visibleDemandTotal,
        用户可见银行卡: userFin.visibleCards.map(c => ({ id: c.id, 银行: c.bankName, 卡名: c.alias || c.cardLabel, 尾号: c.tail4, 活期余额: c.demandBalance })),
        用户定期存单: userFin.activeTerms,
        用户近期账单: userFin.recentLedger.slice(0, 8),
        我的钱包零钱: charFunds.walletCash,
        我的可用普通银行卡: charFunds.normalCards.map(c => ({ id: c.id, 卡名: c.alias || c.cardLabel, 尾号: c.tail4, 活期余额: c.demandBalance })),
        大额银行卡阈值: charFunds.largeTransferThreshold,
        允许我主动向用户转账: allowTransfer,
      };
      const result = await section(character, task, app, data, signal);
      await showSpeech(result.reaction, signal, `${task.id}:speech`);

      // 分段翻看在意的具体区域（钱包账单/副卡/银行卡条；金融中心银行卡/借条/股市/公司）
      for (const [index, step] of (result.steps ?? []).slice(0, 3).entries()) {
        throwIfAborted(signal);
        const target = step.target.trim();
        if (!target) continue;
        if (app === "wallet") {
          const fallbackPos =
            target === "wallet:subcards" ? { x: 0.28, y: 0.48 }
              : target === "wallet:monthly" ? { x: 0.72, y: 0.48 }
                : target === "wallet:bank" ? { x: 0.5, y: 0.34 }
                  : { x: 0.5, y: 0.72 };
          await tapOrPoint(target, fallbackPos, signal);
          if (target === "wallet:ledger") {
            await browseScroll('[data-rp-scroll="wallet"]', signal, { steps: 1, stepRatio: 0.5 });
          }
          await thinkBrief(target === "wallet:subcards" ? "Ta正在查看副卡动态…" : target === "wallet:ledger" ? "Ta正在翻看账单流水…" : "Ta正在查看钱包明细…", signal, 680);
          await showSpeech(step.speech, signal, `${task.id}:step:${index}`);
        } else {
          if (target.startsWith("finance:tab:")) {
            const tabKey = target.slice("finance:tab:".length);
            if (["bank", "iou", "market", "company"].includes(tabKey)) {
              const tabPosMap: Record<string, { x: number; y: number }> = {
                bank: { x: 0.16, y: 0.24 },
                iou: { x: 0.39, y: 0.24 },
                market: { x: 0.62, y: 0.24 },
                company: { x: 0.85, y: 0.24 },
              };
              await tapOrPoint(target, tabPosMap[tabKey], signal);
              setScreen({ app: "finance", section: tabKey });
              await delay(360, signal);
              await browseScroll('[data-rp-scroll="finance"]', signal, { steps: 1, stepRatio: 0.52 });
              await thinkBrief(tabKey === "iou" ? "Ta正在查看借条记录…" : tabKey === "market" ? "Ta正在查看持仓行情…" : tabKey === "company" ? "Ta正在查看公司资产…" : "Ta正在查看银行明细…", signal, 700);
              await showSpeech(step.speech, signal, `${task.id}:step:${index}`);
            }
          } else {
            await tapOrPoint(target, { x: 0.5, y: 0.58 }, signal);
            await browseScroll('[data-rp-scroll="finance"]', signal, { steps: 1, stepRatio: 0.45 });
            await thinkBrief("Ta正在查看银行卡与存单…", signal, 680);
            await showSpeech(step.speech, signal, `${task.id}:step:${index}`);
          }
        }
      }

      if (result.transfer && result.transfer.amount > 0) {
        if (allowTransfer) {
          if (app === "finance") {
            setScreen({ app: "finance", section: "bank" });
            await delay(280, signal);
          }
          const requestedChannel = result.transfer.amount > charFunds.largeTransferThreshold ? "bank_card" : result.transfer.channel;
          await tapOrPoint(`transfer:${requestedChannel}`, requestedChannel === "bank_card" ? { x: 0.72, y: 0.36 } : { x: 0.28, y: 0.36 }, signal);
          await thinkBrief(`Ta正在给你转账 ${formatCnyInt(result.transfer.amount)}…`, signal, 650);
          const tr = await transferReverseCharacterToUser({
            character,
            scope: inspectedScope,
            channel: requestedChannel,
            amount: result.transfer.amount,
            fromCardId: result.transfer.fromCardId,
            note: result.transfer.note || (app === "finance" ? "银行卡转账" : "零花钱"),
            operationId: `${latest.current!.id}:${task.id}:transfer`,
            source: app,
            enforcePermission: true,
            background: isBackground,
          });
          if (tr.ok) {
            await event("action", tr.summaryText, `${latest.current!.id}:${task.id}:transfer`);
            setLoading("");
            setToast(`${character.name}给你转了 ${formatCnyInt(tr.amount)}`);
            await delay(900, signal);
          } else {
            setLoading("");
            await event("control", `我想向${inspectedScope.userName}转账 ${formatCnyInt(result.transfer.amount)}，但未通过校验：${tr.error || "余额不足"}。`, `${latest.current!.id}:${task.id}:transfer_fail`);
          }
        }
      }
      throwIfAborted(signal);
      await tapOrPoint("back", { x: 0.08, y: 0.06 }, signal);
    } else if (task.app === "mail") {
      await tapOrPoint("app:mail", { x: 0.38, y: 0.35 }, signal);
      setScreen({ app: "mail" }); await delay(420, signal);
      await browseScroll('[data-rp-scroll="mail"], .mail-scroll-body', signal, { steps: 1, stepRatio: 0.45, returnTop: true });
      const inspectedScope = latest.current?.scope ?? scope;
      const mailSummary = await loadReverseUserMailSummaryForScope(inspectedScope);
      const allowedTargets = new Set(mailSummary.threads.map(t => `mail:${t.id}`));
      const threadMap = new Map(mailSummary.threads.map(t => [t.id, t]));
      await event(
        "view",
        mailSummary.threads.length > 0
          ? `我打开了${inspectedScope.userName}的邮箱（${mailSummary.address}），看到近期 ${mailSummary.threads.length} 封往来邮件：${mailSummary.threads.slice(0, 6).map(t => `《${t.subject}》（与${t.counterpartyName}）`).join("、")}。`
          : `我打开了${inspectedScope.userName}的邮箱（${mailSummary.address}），近期没有重要往来邮件。`,
        `${task.id}:view`,
      );
      const data = {
        被查用户: inspectedScope.userName,
        用户邮箱地址: mailSummary.address,
        允许代替回复邮件: p.mail.reply,
        近期关键邮件线索: mailSummary.threads.map(t => ({
          id: t.id,
          文件夹: t.folder,
          主题: t.subject,
          往来对象: `${t.counterpartyName} <${t.counterpartyAddress}>`,
          是否拉黑联系: t.isBlacklistReachout,
          可回复: t.canReply,
          最近邮件: t.recentMessages.map(m => ({
            发件人: m.fromName,
            时间: m.createdAt.slice(0, 16).replace("T", " "),
            内容: m.body,
            ...(m.isDraft ? { 状态: "草稿" } : {}),
            ...(m.proxyActorName ? { 代发标记: `由${m.proxyActorName}代发` } : {}),
          })),
        })),
      };
      const result = await section(character, task, "mail", data, signal);
      await showSpeech(result.reaction, signal, `${task.id}:speech`);
      for (const [index, step] of (result.steps ?? []).entries()) {
        const normalizedTarget = step.target.startsWith("mail:") ? step.target : `mail:${step.target}`;
        if (!allowedTargets.has(normalizedTarget)) continue;
        throwIfAborted(signal);
        setScreen({ app: "mail" }); await delay(260, signal);
        await tapOrPoint(normalizedTarget, { x: 0.5, y: 0.32 + Math.min(index, 3) * 0.12 }, signal);
        setScreen({ app: "mail", itemId: normalizedTarget });
        await delay(460, signal);
        await browseScroll('[data-rp-scroll="mail"], .mail-detail-body', signal, { steps: 1, stepRatio: 0.55 });
        await thinkBrief("Ta正在阅读这封邮件…", signal, 760);
        await showSpeech(step.speech, signal, `${task.id}:step:${index}`);
        await tapOrPoint("back", { x: 0.08, y: 0.06 }, signal);
        setScreen({ app: "mail" }); await delay(220, signal);
      }
      const mailReplies = (
        result.mailReplies?.length
          ? result.mailReplies
          : result.mailReply
            ? [result.mailReply]
            : []
      ).slice(0, 1);
      for (const [replyIdx, proposal] of mailReplies.entries()) {
        throwIfAborted(signal);
        const targetThread = threadMap.get(proposal.threadId);
        if (!targetThread || !targetThread.canReply) continue;
        if (!permissions().mail.reply) {
          await event(
            "control",
            `我想代替${inspectedScope.userName}回复邮件《${targetThread.subject}》，但代回复邮件权限已关闭。`,
            `${latest.current!.id}:${task.id}:mail_reply_denied:${replyIdx}`,
          );
          continue;
        }
        await tapOrPoint(`mail:${targetThread.id}`, { x: 0.5, y: 0.34 }, signal);
        setScreen({
          app: "mail",
          itemId: `mail:${targetThread.id}`,
          mailDraft: { body: proposal.body, typing: true },
        });
        await thinkBrief(`Ta正在替你撰写回信给${targetThread.counterpartyName}…`, signal, 950);
        await tapOrPoint("mail:send", { x: 0.82, y: 0.78 }, signal);
        const opId = `${latest.current!.id}:${task.id}:mail_reply:${replyIdx}`;
        const replyRes = await executeReverseMailProxyReply({
          character,
          scope: inspectedScope,
          threadId: targetThread.id,
          body: proposal.body,
          subject: proposal.subject,
          operationId: opId,
          enforcePermission: true,
          background: isBackground,
        });
        if (replyRes.ok) {
          setLoading("");
          setScreen({ app: "mail", itemId: `mail:${targetThread.id}` });
          await delay(900, signal);
          await event(
            "action",
            `[邮箱代回] 我代替${inspectedScope.userName}给${replyRes.recipientName}回复了邮件《${replyRes.subject}》：“${replyRes.body.slice(0, 260)}”（由${character.name}代回，已留存埋点）`,
            opId,
          );
          setToast(`${character.name}代替你回复了「${replyRes.recipientName}」的邮件`);
          await tapOrPoint("back", { x: 0.08, y: 0.06 }, signal);
        } else {
          setLoading("");
          setScreen({ app: "mail", itemId: `mail:${targetThread.id}` });
          await event(
            "control",
            `我想代替${inspectedScope.userName}回复邮件《${targetThread.subject}》，但未能发出：${replyRes.error || "操作被拒"}。`,
            `${opId}:fail`,
          );
        }
      }
      setScreen({ app: "mail" }); await settle(signal);
      await tapOrPoint("back", { x: 0.08, y: 0.06 }, signal);
    } else if (task.app === "xiaohongshu") {
      await tapOrPoint("app:xiaohongshu", { x: 0.62, y: 0.35 }, signal);
      let xhsViewSeq = 1;
      const pushXhsView = (patch: Omit<XhsControlledView, "seq">) => {
        xhsViewSeq += 1;
        setScreen({
          app: "xiaohongshu",
          xhsView: { ...patch, seq: xhsViewSeq },
        });
      };
      pushXhsView({
        tab: "home",
        homeFeedTab: "discover",
        noteId: null,
        dmThreadId: null,
        fanGroupId: null,
        viewingAccountId: null,
        socialGraphTab: null,
      });
      await delay(420, signal);
      await browseScroll('[data-rp-scroll="xhs"], .cp-xhs-scroll', signal, { steps: 2, stepRatio: 0.55, returnTop: true });

      const inspectedScope = latest.current?.scope ?? scope;
      const xhsSummary = loadReverseUserXhsSummaryForScope(character.id, inspectedScope, { background: isBackground });
      if (!xhsSummary.registered) {
        await event("view", `我点开了${inspectedScope.userName}的小红书，但TA还没有开通小红书账号。`, `${task.id}:view`);
        const emptyResult = await section(character, task, "xiaohongshu", {
          被查用户: inspectedScope.userName,
          状态: "用户尚未开通小红书账号",
        }, signal);
        await showSpeech(emptyResult.reaction, signal, `${task.id}:speech`);
      } else {
        const activeAcc = xhsSummary.accounts.find(a => a.isActive) ?? xhsSummary.accounts[0];
        await event(
          "view",
          `我打开了${inspectedScope.userName}的小红书（账号「${activeAcc?.nickname || inspectedScope.userName}」，共 ${xhsSummary.accounts.length} 个号），看到个人笔记 ${xhsSummary.ownNotes.length} 篇、动态笔记 ${xhsSummary.feedNotes.length} 篇、近期私信 ${xhsSummary.dmThreads.length} 条、粉丝群 ${xhsSummary.fanGroups.length} 个、关注 ${xhsSummary.following.length} 人、黑名单 ${xhsSummary.blocked.length} 人。`,
          `${task.id}:view`,
        );

        const data = {
          被查用户: inspectedScope.userName,
          权限: {
            修改资料: p.xiaohongshu.editProfile,
            发布笔记: p.xiaohongshu.publishNote,
            发表评论: p.xiaohongshu.comment,
            关注取关: p.xiaohongshu.follow,
            回复私聊群聊: p.xiaohongshu.message,
            高危操作_删评删私信拉黑退群解散群: p.xiaohongshu.dangerous,
            薯币钱包: "只读禁止充值提现打赏",
          },
          主小号资料: xhsSummary.accounts,
          用户近期发布的笔记: xhsSummary.ownNotes,
          近期信息流与互动笔记: xhsSummary.feedNotes,
          近期私信会话: xhsSummary.dmThreads,
          已加入或自建粉丝群: xhsSummary.fanGroups,
          关注列表: xhsSummary.following,
          黑名单列表: xhsSummary.blocked,
          单次最多写操作数: MAX_REVERSE_XHS_WRITE_ACTIONS,
        };

        const result = await section(character, task, "xiaohongshu", data, signal);
        await showSpeech(result.reaction, signal, `${task.id}:speech`);

        // 1) 按 steps 联动嵌入式小红书页面逐项翻看（补齐真实模拟触点 + 平滑滑看 + 左下角分段思考态）
        for (const [index, step] of (result.steps ?? []).slice(0, 8).entries()) {
          throwIfAborted(signal);
          const target = step.target.trim();
          let matchedView: Omit<XhsControlledView, "seq"> | null = null;
          let preTapTarget: string | null = null;
          let preTapFallback = { x: 0.5, y: 0.5 };
          let thinkLabel = "Ta正在查看小红书…";

          if (target === "profile") {
            matchedView = { tab: "profile", profileTab: "notes", noteId: null, dmThreadId: null, fanGroupId: null, viewingAccountId: null, socialGraphTab: null };
            preTapTarget = "xhs:tab:profile";
            preTapFallback = { x: 0.88, y: 0.94 };
            thinkLabel = "Ta正在查看你的主页…";
          } else if (target === "messages") {
            matchedView = { tab: "messages", noteId: null, dmThreadId: null, fanGroupId: null, viewingAccountId: null, socialGraphTab: null };
            preTapTarget = "xhs:tab:messages";
            preTapFallback = { x: 0.69, y: 0.94 };
            thinkLabel = "Ta正在查看消息与私信…";
          } else if (target === "social:following") {
            matchedView = { tab: "profile", noteId: null, dmThreadId: null, fanGroupId: null, viewingAccountId: null, socialGraphTab: "following" };
            preTapTarget = "social:following";
            preTapFallback = { x: 0.22, y: 0.34 };
            thinkLabel = "Ta正在查看你的关注列表…";
          } else if (target === "social:blocked") {
            matchedView = { tab: "profile", noteId: null, dmThreadId: null, fanGroupId: null, viewingAccountId: null, socialGraphTab: "blocked" };
            preTapTarget = "social:blocked";
            preTapFallback = { x: 0.25, y: 0.42 };
            thinkLabel = "Ta正在查看你的黑名单…";
          } else if (target.startsWith("note:")) {
            const noteId = target.slice(5);
            if (xhsSummary.whitelist.noteIds.has(noteId)) {
              matchedView = { tab: "home", noteId, dmThreadId: null, fanGroupId: null, viewingAccountId: null, socialGraphTab: null };
              preTapTarget = `note:${noteId}`;
              preTapFallback = { x: index % 2 === 0 ? 0.28 : 0.72, y: 0.44 };
              thinkLabel = "Ta正在看这篇笔记和评论…";
            }
          } else if (target.startsWith("dm:")) {
            const threadId = target.slice(3);
            if (xhsSummary.whitelist.dmThreadIds.has(threadId)) {
              matchedView = { tab: "messages", noteId: null, dmThreadId: threadId, fanGroupId: null, viewingAccountId: null, socialGraphTab: null };
              preTapTarget = `dm:${threadId}`;
              preTapFallback = { x: 0.5, y: 0.48 };
              thinkLabel = "Ta正在翻看这段私信聊天…";
            }
          } else if (target.startsWith("group:")) {
            const groupId = target.slice(6);
            if (xhsSummary.whitelist.fanGroupIds.has(groupId)) {
              matchedView = { tab: "messages", noteId: null, dmThreadId: null, fanGroupId: groupId, viewingAccountId: null, socialGraphTab: null };
              preTapTarget = "xhs:fangroups";
              preTapFallback = { x: 0.28, y: 0.28 };
              thinkLabel = "Ta正在查看粉丝群聊天…";
            }
          } else if (target.startsWith("account:")) {
            const accId = target.slice(8);
            if (xhsSummary.whitelist.accountIds.has(accId)) {
              matchedView = { tab: "profile", noteId: null, dmThreadId: null, fanGroupId: null, viewingAccountId: accId, socialGraphTab: null };
              preTapFallback = { x: 0.45, y: 0.36 };
              thinkLabel = "Ta正在查看对方主页…";
            }
          }
          if (!matchedView) continue;
          if (preTapTarget) {
            await tapOrPoint(preTapTarget, preTapFallback, signal);
          } else {
            await tapPoint(preTapFallback.x, preTapFallback.y, signal);
          }
          pushXhsView(matchedView);
          await delay(460, signal);
          await browseScroll('[data-rp-scroll="xhs"], .cp-xhs-scroll', signal, { steps: 1, stepRatio: 0.55 });
          await thinkBrief(thinkLabel, signal, 760);
          await showSpeech(step.speech, signal, `${task.id}:step:${index}`);
        }

        // 2) 依次幂等执行最多 4 个小红书真实写操作并实时联动刷新画面（不强迫执行，xhsActions 为空时直接跳过）
        const actions = (result.xhsActions ?? []).slice(0, MAX_REVERSE_XHS_WRITE_ACTIONS);
        for (const [actIdx, action] of actions.entries()) {
          throwIfAborted(signal);
          const preView = resolveControlledViewForXhsAction(action, xhsSummary);
          pushXhsView(preView);
          await delay(450, signal);
          await thinkBrief("Ta正在小红书上操作…", signal, 640);
          await tapPoint(action.kind === "toggle_like" || action.kind === "toggle_save" ? 0.72 : 0.55, action.kind === "edit_profile" ? 0.38 : 0.84, signal);
          const opId = `${latest.current!.id}:${task.id}:xhs_act:${actIdx}`;
          const execRes = await executeReverseXhsAction({
            character,
            scope: inspectedScope,
            summary: xhsSummary,
            action,
            operationId: opId,
            background: isBackground,
          });
          if (execRes.ok) {
            setLoading("");
            if (execRes.controlledViewPatch) {
              pushXhsView(execRes.controlledViewPatch);
            } else {
              pushXhsView(preView);
            }
            await delay(850, signal);
            await event("action", execRes.summaryText, opId);
            setToast(execRes.summaryText.replace(/^\[小红书代操作\]\s*/, "").slice(0, 60));
            if (action.speech) {
              await showSpeech(action.speech, signal, `${task.id}:xhs_act_speech:${actIdx}`);
            }
          } else if (execRes.denied) {
            setLoading("");
            await event(
              "control",
              `我想在${inspectedScope.userName}的小红书执行操作，但${execRes.error || "对应权限已关闭"}。`,
              `${opId}:denied`,
            );
          } else if (execRes.error) {
            setLoading("");
            await event(
              "control",
              `我想在${inspectedScope.userName}的小红书执行操作，但未能生效：${execRes.error}`,
              `${opId}:fail`,
            );
          }
        }

        if (result.farewell) {
          await tapOrPoint("xhs:tab:profile", { x: 0.88, y: 0.94 }, signal);
          pushXhsView({
            tab: "profile",
            profileTab: "notes",
            noteId: null,
            dmThreadId: null,
            fanGroupId: null,
            viewingAccountId: null,
            socialGraphTab: null,
          });
          await delay(480, signal);
          await showSpeech(result.farewell, signal, `${task.id}:xhs_farewell`);
        }
      }
      await tapOrPoint("back", { x: 0.08, y: 0.06 }, signal);
      setScreen({ app: "xiaohongshu" }); await settle(signal);
    } else if (task.app) {
      const app = task.app; await tap(`app:${app}`, signal);
      const sectionName = app === "shopping" ? (p.shopping.cart ? "cart" : p.shopping.orders ? "orders" : "favorites") : app === "browser" ? (p.browser.history ? "history" : "bookmarks") : "shelf";
      setScreen({ app, section: sectionName }); await settle(signal);
      const inspectedScope = latest.current?.scope ?? scope;
      const shopping = app === "shopping" ? loadReverseShoppingViewForScope(inspectedScope) : { cartItems: [], orders: [], favorites: [] }, browser = app === "browser" ? loadUserBrowser(inspectedScope) : [], books = app === "reading" ? loadBooks() : [];
      let data: unknown, allowed = new Set<string>();
      if (app === "shopping") {
        data = {
          购物车: p.shopping.cart ? shopping.cartItems : "无权查看",
          订单: p.shopping.orders ? shopping.orders : "无权查看",
          收藏商品: shopping.favorites,
          我的可用资产: await reverseCharacterFunds(character.id),
        };
        allowed = new Set([
          "favorites",
          ...(p.shopping.cart ? ["cart", ...shopping.cartItems.map(item => "cart:" + item.id)] : []),
          ...(p.shopping.orders ? ["orders", ...shopping.orders.map(item => "order:" + item.id)] : []),
        ]);
        await event("view", `我查看了${inspectedScope.userName}的购物APP。${p.shopping.cart ? `购物车：${shopping.cartItems.map(item => `${item.title} ${item.priceLabel} ${item.quantityLabel}`).join("；") || "空"}。` : ""}${p.shopping.orders ? `订单：${shopping.orders.map(item => `${item.summary} ${item.totalLabel} ${item.statusLabel}`).join("；") || "空"}。` : ""}${shopping.favorites.length ? `收藏：${shopping.favorites.slice(0, 6).map(item => `${item.title}(${item.priceLabel})`).join("、")}。` : ""}`, `${task.id}:view`);
      } else if (app === "browser") {
        const entries = browser.filter(item => p.browser[item.kind]);
        data = { 历史记录: p.browser.history ? entries.filter(item => item.kind === "history") : "无权查看", 收藏夹: p.browser.bookmarks ? entries.filter(item => item.kind === "bookmarks") : "无权查看" };
        allowed = new Set([...(p.browser.history ? ["history"] : []), ...(p.browser.bookmarks ? ["bookmarks"] : []), ...entries.map(item => "entry:" + item.id)]);
        await event("view", `我查看了${scope.userName}的浏览器。${entries.map(item => `${item.kind === "history" ? "历史记录" : "收藏"}《${item.title}》 ${item.url}：${item.description}`).join("；") || "允许查看的栏目没有记录"}。`, `${task.id}:view`);
      } else {
        data = { 书架: books.map(({ id, title }) => ({ id, title })) }; allowed = new Set(books.map(item => "book:" + item.id));
        await event("view", `我查看了${scope.userName}的阅读书架，书名有：${books.map(item => `《${item.title}》`).join("、") || "书架为空"}。`, `${task.id}:view`);
      }
      const result = await section(character, task, app, data, signal);
      if (!result.payCartIds?.length) await showSpeech(result.reaction, signal, `${task.id}:speech`);
      for (const [index, step] of (result.steps ?? []).entries()) {
        if (!allowed.has(step.target)) continue;
        throwIfAborted(signal);
        let nextSection = sectionName;
        if (["cart", "orders", "favorites", "history", "bookmarks"].includes(step.target)) nextSection = step.target;
        else if (step.target.startsWith("cart:")) nextSection = "cart";
        else if (step.target.startsWith("order:")) nextSection = "orders";
        else if (step.target.startsWith("entry:")) nextSection = browser.find(item => item.id === step.target.slice(6))?.kind ?? nextSection;
        setScreen({ app, section: nextSection }); await delay(260, signal);
        await tap(step.target, signal);
        const entersDetail = !step.target.startsWith("book:") && step.target.includes(":");
        if (entersDetail) {
          setScreen({ app, section: nextSection, itemId: step.target });
          await delay(460, signal);
          await thinkBrief(app === "shopping" && step.target.startsWith("order:") ? "Ta正在查看订单详情…" : "Ta正在查看详情…", signal, 640);
        } else {
          await delay(460, signal);
        }
        await showSpeech(step.speech, signal, `${task.id}:step:${index}`);
        if (entersDetail) {
          await tap("back", signal);
          setScreen({ app, section: nextSection });
          await delay(240, signal);
        }
      }
      if (app === "shopping" && result.payCartIds?.length) {
        const ids = result.payCartIds;
        if (!p.shopping.cart) throw new Error("购物车权限已关闭。");
        setScreen({ app, section: "cart" }); await settle(signal); await tap("buy", signal);
        const summary = await payReverseCart(character, inspectedScope, ids, `${latest.current!.id}:${task.id}:purchase`, isBackground);
        await event("action", `我用自己的资产替${inspectedScope.userName}购买了${summary}。`, `${latest.current!.id}:${task.id}:purchase`);
        throwIfAborted(signal); await showSpeech(result.reaction, signal, `${task.id}:speech`);
      }
    }
    throwIfAborted(signal); await taskState(task.id, "done");
    if (task.kind !== "desktop" && task.kind !== "conversation" && !(task.kind === "app" && task.app === "chat")) { setScreen({ app: "desktop" }); await settle(signal); }
  }
  async function invite(character: Character, signal: AbortSignal) {
    const record = latest.current!, target = loadChatSessions().find(item => item.id === record.inviteSessionId);
    if (!target || target.isGroup || target.contactId !== character.id || (target.chatAccountId || null) !== scope.chatAccountId) throw new Error("邀请会话已不可用。");
    let messageId = record.inviteMessageId;
    if (!messageId || !loadChatMessages(target.id).some(item => item.id === messageId)) {
      const card = pushChatMessage({ role: "user", sessionId: target.id, senderName: scope.userName, mediaType: "app_card", content: "主动邀请你共享屏幕，是否同意？",
        mediaData: { appId: "reverse-phone", appName: "他来查岗", appCardTitle: "主动邀请你共享屏幕，是否同意？", appCardBody: "等待角色回应", appSceneId: record.id } });
      messageId = card.id; await persist({ ...latest.current!, inviteMessageId: card.id });
      await chatDb.messages.put(card);
      window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: target.id } }));
    }
    setLoading("等待角色同意共享屏幕…");
    const response = record.invitation ?? await requestReverseSection(character, scope, "invite", { 用户: scope.userName, 邀请: "主动邀请你共享屏幕，是否同意？" }, signal);
    const result = { accepted: response.accepted === true, reaction: response.reaction || (response.accepted ? "好，让我看看。" : "现在先不了。") };
    throwIfAborted(signal);
    await persist({ ...latest.current!, invitation: result });
    const card = loadChatMessages(target.id).find(item => item.id === messageId);
    if (card) {
      updateMessageMediaData(messageId, { ...card.mediaData, appCardBody: result.accepted ? "角色已同意共享屏幕" : "角色暂未同意共享屏幕" });
      await chatDb.messages.put(loadChatMessages(target.id).find(item => item.id === messageId)!);
    }
    const answer = loadChatMessages(target.id).find(item => item.mediaData?.reversePhoneOperationId === record.id + ":invite-answer")
      ?? pushChatMessage({ role: "assistant", sessionId: target.id, senderName: character.name, content: result.reaction, mediaData: { reversePhoneOperationId: record.id + ":invite-answer" } });
    await chatDb.messages.put(answer);
    window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: target.id } }));
    await event("control", result.accepted ? "我同意了共享屏幕邀请。" : "我没有同意这次共享屏幕邀请。", record.id + ":consent");
    await persist({ ...latest.current!, accepted: result.accepted, status: result.accepted ? "running" : "stopped" });
    await showSpeech(result.reaction, signal, `${record.id}:invite`);
    return result.accepted;
  }
  async function execute() {
    if (busy.current || !latest.current) return;
    busy.current = true; const control = new AbortController(); controller.current = control;
    setRunning(true); setError("");
    const leaseToken=reverseId(); let leased=false; let cancelHeartbeat:(()=>void)|undefined;
    try {
      leased=await acquireReverseLease(scope,latest.current!.id,leaseToken);
      if(!leased)throw new Error("手机正在由另一场查岗使用，请稍后继续。");
      cancelHeartbeat=bgSetInterval(()=>{void acquireReverseLease(scope,latest.current!.id,leaseToken).then(ok=>{if(!ok)control.abort();}).catch(()=>control.abort());},30000);
      assertReverseScope(scope, { background: isBackground, characterId: latest.current!.characterId, strictBinding: Boolean(options.enforceStrictBinding) }); await hydrateChatStorage();
      if (!options.invitationOnly) {
        await hydrateReadingStorage();
        for (const receipt of await recoverReversePayments(scope, latest.current!.id, { background: isBackground, characterId: latest.current!.characterId })) await event("action", receipt.text, receipt.id);
      }
      throwIfAborted(control.signal);
      await persist({ ...latest.current!, status: "running", error: undefined });
      if (latest.current!.inviteSessionId && latest.current!.accepted !== true && !(await invite(actor(), control.signal))) return;
      throwIfAborted(control.signal);
      if (options.invitationOnly) {
        await persist({ ...latest.current!, status: "paused" });
        throwIfAborted(control.signal); options.onAccepted?.(latest.current!.id); return;
      }
      while (latest.current!.tasks.some(task => task.state === "pending")) {
        const task = latest.current!.tasks.find(task => task.state === "pending")!;
        await playTask(task, control.signal);
      }
      await showSpeech(farewell.current || (latest.current?.origin === "stealth" ? "看完了，先退出手机。" : "看完了，手机还给你。"), control.signal, latest.current!.id + ":farewell");
      await persist({ ...latest.current!, status: "completed" }, true); setScreen({ app: "desktop" });
    } catch (cause) {
      if (!control.signal.aborted && !isAbortError(cause)) { const message = cause instanceof Error ? cause.message : "查岗失败，请重试或跳过这部分。"; setError(message); await persist({ ...latest.current!, status: "paused", error: message }, true); }
    } finally { cancelHeartbeat?.(); if(leased)await acquireReverseLease(scope,latest.current!.id,leaseToken,true).catch(()=>{}); controller.current = null; busy.current = false; if (lifetime.current) { setRunning(false); setLoading(""); setTouch(value => ({ ...value, visible: false, pressed: false })); } }
  }
  async function start(withInvite = false) {
    if (busy.current || preparing.current) return;
    preparing.current = true; const version = ++interruption.current;
    try {
      const character = loadCharacters().find(item => item.id === characterId); if (!character) throw new Error("请选择查岗角色。");
      if (options.enforceStrictBinding || isBackground) {
        const binding = checkReverseCharacterBinding(character.id, scope);
        if (!binding.ok) {
          throw new Error(binding.reason || "该角色未绑定到当前用户，请先切回对应用户或在绑定设置中修改。");
        }
      }
      const value = { ...createReverseSession(character, scope), ...(withInvite && inviteSessionId ? { inviteSessionId } : {}) };
      farewell.current = ""; currentTask.current = value.tasks[0]; setSpeech(""); await persist(value); if (version === interruption.current && lifetime.current) await execute();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "无法开始查岗。"); }
    finally { preparing.current = false; }
  }
  async function stop() {
    interruption.current++;
    controller.current?.abort(); setSpeech(""); setLoading("");
    if (latest.current && latest.current.status !== "completed") {
      await event("control", "用户抢回了手机，我停止了查岗。");
      await persist({ ...latest.current!, status: "stopped" }, true);
    }
    setRunning(false); setScreen({ app: "desktop" });
  }
  async function skip(block = false) {
    const version = ++interruption.current;
    const task = currentTask.current ?? latest.current?.tasks.find(item => item.state === "pending");
    controller.current?.abort(); setSpeech(""); setLoading("");
    if (!task || !latest.current) return;
    // Wait for the aborted request's finally block before starting its replacement.
    while (busy.current) await delay(20);
    if (!lifetime.current || version !== interruption.current || latest.current.status === "stopped") return;
    for (const receipt of await recoverReversePayments(scope, latest.current.id, { background: isBackground, characterId: latest.current.characterId })) await event("action", receipt.text, receipt.id);
    if (latest.current.inviteSessionId && latest.current.accepted !== true) { await stop(); return; }
    await taskState(task.id, "skipped");
    if ((task.kind === "app" && task.app === "chat") || (task.app === "favorites" && block)) await persist({ ...latest.current!, tasks: latest.current!.tasks.map(item => item.app === task.app && item.state === "pending" ? { ...item, state: "skipped" } : item) });
    await event("control", block ? `用户阻止了我继续查看${task.kind === "conversation" ? "当前聊天会话" : task.app ? REVERSE_APPS[task.app] : "当前页面"}，这部分本次不再查看。` : "我跳过了当前未完成的部分。");
    if (version !== interruption.current) return;
    if (block) {
      const control = new AbortController(); controller.current = control; busy.current = true; setRunning(true); setLoading("…");
      let failed = false;
      try { const result = await requestReverseSection(actor(), scope, "blocked", { 用户说: "不要看这个" }, control.signal, { origin: latest.current?.origin, userIntervened: true }); await showSpeech(result.reaction, control.signal, task.id + ":blocked"); }
      catch (cause) { if (!isAbortError(cause)) { failed = true; const message = cause instanceof Error ? cause.message : "回应失败。"; setError(message); await persist({ ...latest.current!, status: "paused", error: message }, true); } }
      finally { controller.current = null; busy.current = false; setRunning(false); setLoading(""); }
      if (failed || control.signal.aborted || !lifetime.current) return;
    }
    setScreen({ app: "desktop" }); await execute();
  }
  async function restore(id: string) {
    const value = loadReverseSession(id, false);
    if (!value || value.scope.key !== scope.key) { setError("找不到当前账号的查岗记录。"); return; }
    latest.current = value; currentTask.current = value.tasks.find(item => item.state === "pending") ?? null; setSession(value); setCharacterId(value.characterId); setError(value.error ?? "");
  }
  useEffect(() => {
    let alive=true;
    void hydrateKvDb().then(async()=>{
      if(!alive)return;
      if(!resumeSessionId&&!inviteSessionId&&reversePhoneBusy(scope)){setToast("有查岗正在进行或等待释放控制，可从记录查看，稍后继续。");return;}
      const recover=resumeSessionId??(!inviteSessionId?loadReverseSessionSummaries(scope).find(record=>["running","paused"].includes(record.status)&&(!initialCharacterId||record.characterId===initialCharacterId))?.id:undefined);
      if(recover){await restore(recover);const record=latest.current;if(!alive||record?.scope.key!==scope.key||record.id!==recover||["stopped","completed"].includes(record.status))return;if(record.status==="running"&&!options.autoContinue){await persist({...record,status:"paused",error:"上次查岗中断，已完成的操作保留。可继续或结束。"});}if(options.invitationOnly||(options.autoContinue&&record.accepted===true))void execute();}
      else if(inviteSessionId&&options.invitationOnly)void start(true);
    }).catch(error=>{if(alive)setError(error instanceof Error?error.message:"查岗记录读取失败，可退出后重新进入。");});
    return()=>{alive=false;};
  }, []);

  return { characterId, setCharacterId, session, screen, setScreen, running, loading, speech, error, toast, setToast, touch,
    start, execute, stop, skip, restore, currentTask };
}
