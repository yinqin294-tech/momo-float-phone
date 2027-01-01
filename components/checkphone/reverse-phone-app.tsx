"use client";

import { IconGlyph } from "@/components/icon-glyph";
import { isAbortError } from "@/lib/abort-utils";
import { bgSetTimeout } from "@/lib/bg-timer";
import { useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { BookHeart, BookOpen, Globe, Landmark, LockKeyhole, Mail, MessageCircle, ShoppingBag, Settings, History, ChevronLeft, Wallet } from "lucide-react";
import { loadCharacters } from "@/lib/character-storage";
import { payReverseCart, resolveReverseUserAccountId, resolveReverseUserMailAccountId } from "@/lib/reverse-phone-actions";
import { loadBooks } from "@/lib/reading-storage";
import { getThemeAssetMap, readThemeProfile } from "@/lib/theme-storage";
import { appendReverseReplay, checkReverseCharacterBinding, loadReverseSession, loadReverseSettings, loadUserBrowser, resolveReversePermissions, reverseId, reverseScope, isReverseRecordUnread } from "@/lib/reverse-phone-storage";
import { REVERSE_APPS, type ReverseSession, type ReverseApp, type ReverseScope } from "@/lib/reverse-phone-types";
import { loadXhsCoreBucket, resolveXhsWorldviewIdForOwner } from "@/lib/xiaohongshu-v2-storage";
import type { XhsActorPerspective } from "@/lib/xiaohongshu-v2-types";
import { ReversePhoneReplay, freezeReverseFrame } from "./reverse-phone-replay";
import { ReversePhoneHistory } from "./reverse-phone-history";
import { useReverseRecords } from "./use-reverse-records";
import { ReversePhoneSettings } from "./reverse-phone-settings";
import { ReverseFavoritesPage } from "./reverse-favorites-page";
import { ReverseCharacterTransferBar } from "./reverse-character-transfer-bar";
import { UserBrowser } from "./user-browser";
import { useReversePhone, type ReverseScreen } from "./use-reverse-phone";
import "@/styles/reverse-phone.css";

const PhoneChatApp = dynamic(() => import("@/components/chat/phone-chat-app").then(module => module.PhoneChatApp), { ssr: false });
const MailApp = dynamic(() => import("@/components/mail/mail-app").then(module => module.MailApp), { ssr: false });
const XiaohongshuApp = dynamic(() => import("@/components/xiaohongshu/xiaohongshu-app").then(module => module.XiaohongshuApp), { ssr: false });
const ShoppingApp = dynamic(() => import("@/components/shopping/shopping-app").then(module => module.ShoppingApp), { ssr: false });
const WalletPanel = dynamic(() => import("@/components/chat/wallet-panel").then(module => module.WalletPanel), { ssr: false });
const FinanceApp = dynamic(() => import("@/components/finance/finance-app").then(module => module.FinanceApp), { ssr: false });
const ICONS = { chat: MessageCircle, mail: Mail, xiaohongshu: BookHeart, shopping: ShoppingBag, wallet: Wallet, finance: Landmark, browser: Globe, reading: BookOpen };

/** 反查手机嵌入式小红书 V2 宿主：严格锁死显式绑定用户，绝不退化默认用户或跨 user 读数。 */
function ReverseXiaohongshuHost({
  characterId,
  scope,
  screen,
  onBack,
  onToast,
}: {
  characterId: string;
  scope: ReverseScope;
  screen: ReverseScreen;
  onBack: () => void;
  onToast?: (msg: string) => void;
}) {
  const binding = checkReverseCharacterBinding(characterId, scope);
  const boundUserId = binding.ok ? binding.boundUserId : null;
  const xhsCore = useMemo(() => (boundUserId ? loadXhsCoreBucket(boundUserId) : null), [boundUserId]);
  const worldviewId = useMemo(
    () => (boundUserId ? resolveXhsWorldviewIdForOwner(boundUserId) : null),
    [boundUserId],
  );
  const perspective = useMemo<XhsActorPerspective | null>(() => {
    if (!boundUserId || !worldviewId) return null;
    return {
      kind: "user",
      ownerUserId: boundUserId,
      worldviewId,
      accountId: xhsCore?.activeUserAccountId || undefined,
    };
  }, [boundUserId, worldviewId, xhsCore?.activeUserAccountId]);

  if (!binding.ok || !boundUserId || !perspective) {
    return (
      <section className="rp-panel rp-locked">
        <LockKeyhole size={42} />
        <h2>无法访问小红书</h2>
        <p>{binding.reason || "该角色未绑定到当前用户，请先切回对应用户或在绑定设置中修改。"}</p>
        <button type="button" className="rp-primary" onClick={onBack}>返回桌面</button>
      </section>
    );
  }

  if (!xhsCore?.registered) {
    return (
      <section className="rp-panel rp-locked">
        <BookHeart size={42} />
        <h2>尚未开通小红书</h2>
        <p>{scope.userName} 还没有在当前账号下注册小红书，暂无可查看内容。</p>
        <button type="button" className="rp-primary" onClick={onBack}>返回桌面</button>
      </section>
    );
  }

  return (
    <div className="rp-embedded-host rp-embedded-host--xhs">
      <XiaohongshuApp
        key={`rp-xhs:${boundUserId}:${characterId}`}
        perspective={perspective}
        embedded="reverse"
        controlledView={screen.xhsView}
        onClose={onBack}
        onNotice={onToast}
      />
    </div>
  );
}

function Avatar({ src, name }: { src?: string | null; name: string }) {
  return <span className="rp-avatar">{src ? <img src={src} alt={name} onError={event => { event.currentTarget.style.display = "none"; }} /> : name.slice(0, 1)}</span>;
}

/** The controlled phone reuses the real chat/shopping/wallet/finance renderers; other apps expose only permitted modules. */
function InspectionPage({ screen, scope, characterId, onBack, onScreen, onToast, background = false }: { screen: ReverseScreen; scope: ReverseScope; characterId: string; onBack: () => void; onScreen: (value: ReverseScreen) => void; onToast?: (msg: string) => void; background?: boolean }) {
  const p = resolveReversePermissions(characterId, scope);
  if (screen.app === "desktop") return null;
  if (screen.locked || p.modes[screen.app] === "locked") return <section className="rp-panel rp-locked"><LockKeyhole size={46} /><h2>该APP已被用户隐私锁定</h2><p>{REVERSE_APPS[screen.app]}的内容不可查看。</p></section>;
  if (p.modes[screen.app] === "hidden") return <section className="rp-panel rp-locked"><p>当前应用不可用</p></section>;
  const inspectedAccountId = resolveReverseUserAccountId(scope);
  const character = loadCharacters().find(item => item.id === characterId);
  if (screen.app === "chat") return <div className="rp-chat-host"><PhoneChatApp key={`${scope.key}:${characterId}`} onClose={onBack} inspectionControl={screen.chat ?? { page: "messages" }} inspectionViewer={{characterId,scope}} /></div>;
  if (screen.app === "mail") {
    const inspectedMailAccountId = resolveReverseUserMailAccountId(scope);
    const focusedThreadId = screen.itemId?.startsWith("mail:") ? screen.itemId.slice(5) : null;
    return (
      <div className="rp-embedded-host">
        <MailApp
          key={`rp-mail:${inspectedMailAccountId}:${characterId}`}
          mode="reverse"
          onClose={onBack}
          onNotice={onToast}
          reverseInspection={{
            characterId,
            characterName: character?.name ?? "Ta",
            userName: scope.userName,
            lockedMailAccountId: inspectedMailAccountId,
            allowReply: p.mail.reply,
            focusedThreadId,
            draftReply: screen.mailDraft?.body,
            typingReply: screen.mailDraft?.typing,
          }}
        />
      </div>
    );
  }
  if (screen.app === "xiaohongshu") {
    return (
      <ReverseXiaohongshuHost
        characterId={characterId}
        scope={scope}
        screen={screen}
        onBack={onBack}
        onToast={onToast}
      />
    );
  }
  if (screen.app === "shopping") {
    const controlledTab = screen.section === "cart" || screen.section === "orders" || screen.section === "favorites" || screen.section === "home"
      ? screen.section
      : undefined;
    const focusedOrderId = screen.itemId?.startsWith("order:") ? screen.itemId.slice(6) : null;
    return (
      <div className="rp-embedded-host">
        <ShoppingApp
          key={`rp-shop:${inspectedAccountId}:${characterId}`}
          accountId={inspectedAccountId}
          onClose={() => onBack()}
          reverseInspection={{
            characterId,
            characterName: character?.name ?? "Ta",
            userName: scope.userName,
            permissions: p.shopping,
            controlledTab,
            focusedOrderId,
            onCharacterPayCart: character
              ? async cartKeys => {
                  try {
                    const summary = await payReverseCart(character, scope, cartKeys, `rp_manual_pay:${reverseId()}`);
                    const msg = `${character.name}已替${scope.userName}买单：${summary}`;
                    onToast?.(msg);
                    return { ok: true, message: msg };
                  } catch (err) {
                    const msg = err instanceof Error ? err.message : "角色代付失败";
                    return { ok: false, message: msg };
                  }
                }
              : undefined,
          }}
        />
      </div>
    );
  }
  if (screen.app === "wallet") {
    return (
      <div className="rp-embedded-host">
        <WalletPanel
          key={`rp-wallet:${inspectedAccountId}:${characterId}`}
          onBack={onBack}
          lockedAccountId={inspectedAccountId}
          isReverseInspection
          onOpenFinance={() => {
            if (p.modes.finance === "hidden") {
              onToast?.("金融中心已被用户系统限制，无法进入");
              return;
            }
            onScreen({ app: "finance", locked: p.modes.finance === "locked" });
          }}
          extraActionSlot={
            p.wallet.transfer ? (
              <ReverseCharacterTransferBar
                character={character}
                scope={scope}
                source="wallet"
                defaultChannel="wallet"
                onTransferred={msg => onToast?.(msg)}
              />
            ) : undefined
          }
        />
      </div>
    );
  }
  if (screen.app === "finance") {
    const controlledFinanceTab =
      screen.section === "bank" || screen.section === "iou" || screen.section === "market" || screen.section === "company"
        ? screen.section
        : "bank";
    return (
      <div className="rp-embedded-host">
        <FinanceApp
          key={`rp-finance:${inspectedAccountId}:${characterId}`}
          onClose={onBack}
          initialTab={controlledFinanceTab}
          lockedAccountId={inspectedAccountId}
          isReverseInspection
          extraActionSlot={
            p.finance.transfer ? (
              <ReverseCharacterTransferBar
                character={character}
                scope={scope}
                source="finance"
                defaultChannel="bank_card"
                onTransferred={msg => onToast?.(msg)}
              />
            ) : undefined
          }
        />
      </div>
    );
  }
  if (screen.app === "favorites") return <ReverseFavoritesPage scope={scope} characterId={characterId} screen={screen} onScreen={onScreen} onBack={onBack} background={background} />;
  const section = screen.section ?? (screen.app === "browser" ? "history" : "shelf");
  const entries = screen.app === "browser" ? loadUserBrowser(scope).filter(item => p.browser[item.kind]) : [];
  const books = screen.app === "reading" ? loadBooks() : [];
  const entry = entries.find(item => "entry:" + item.id === screen.itemId);
  const changeTab = (value: string) => onScreen({ app: screen.app, section: value });
  return <section className="rp-panel">
    <header className="rp-header"><button data-reverse-target="back" onClick={onBack}><ChevronLeft size={18} />桌面</button><h2>{REVERSE_APPS[screen.app]}</h2><span /></header>
    {screen.app === "browser" && <nav className="rp-tabs">{p.browser.history && <button data-rp-target="history" aria-pressed={section === "history"} onClick={() => changeTab("history")}>历史记录</button>}{p.browser.bookmarks && <button data-rp-target="bookmarks" aria-pressed={section === "bookmarks"} onClick={() => changeTab("bookmarks")}>收藏夹</button>}</nav>}
    <main className="rp-scroll" key={`${screen.app}:${section}:${screen.itemId ?? ""}`}>
      {entry ? <article className="rp-detail"><small>{entry.kind === "history" ? "历史记录" : "收藏夹"}</small><h2>{entry.title}</h2><small>{entry.url}</small><p>{entry.description}</p></article>
        : <>
          {screen.app === "browser" && (p.browser[section as "history" | "bookmarks"] ? <>{entries.filter(item => item.kind === section).map(item => <button className="rp-card" data-rp-target={`entry:${item.id}`} key={item.id} onClick={() => onScreen({ ...screen, itemId: "entry:" + item.id })}><b>{item.title}</b><small>{item.url}</small><p>{item.description}</p></button>)}{!entries.some(item => item.kind === section) && <p className="rp-empty">这里暂时没有记录</p>}</> : <p className="rp-empty">历史记录和收藏夹均未开放查看</p>)}
          {screen.app === "reading" && <><h3>我的书架</h3><div className="rp-books">{books.map((book, index) => <div className={`rp-book rp-book-${index % 4}`} data-rp-target={`book:${book.id}`} key={book.id}><BookOpen size={24} /><span>{book.title}</span></div>)}</div>{!books.length && <p className="rp-empty">书架上还没有书</p>}</>}
        </>}
    </main>
  </section>;
}

export function ReversePhoneApp({ initialCharacterId, resumeSessionId, autoContinue = false, initialReplayId, initialPanel, background = false, onFinished, onClose }: { initialCharacterId?: string; resumeSessionId?: string; autoContinue?: boolean; initialReplayId?:string; initialPanel?:"history"; background?:boolean; onFinished?:(record:ReverseSession)=>void; onClose: () => void }) {
  const [scope] = useState<ReverseScope>(() => (resumeSessionId ? loadReverseSession(resumeSessionId, false)?.scope : null) ?? reverseScope()), host = useRef<HTMLDivElement>(null);
  const run = useReversePhone(scope, host, initialCharacterId, undefined, resumeSessionId, { autoContinue, background, enforceStrictBinding: true });
  const inspectedScope = run.session?.scope ?? scope;
  const captureBusy=useRef(false);
  const [replayId,setReplayId]=useState<string|undefined>(initialReplayId); const started=useRef(false),finished=useRef(false);
  const [panel, setPanel] = useState<"settings" | "browser" | "history" | null>(initialPanel??null);
  const [bindingTick, setBindingTick] = useState(0);
  const [theme] = useState(readThemeProfile), [assets, setAssets] = useState<Record<string, string>>({});
  const characters = loadCharacters(), activeCharId = run.running ? (run.session?.characterId ?? run.characterId) : run.characterId, character = characters.find(item => item.id === activeCharId);
  const settings = loadReverseSettings(scope);
  const records = useReverseRecords(scope);
  useEffect(() => {
    const refreshBinding = () => setBindingTick(tick => tick + 1);
    window.addEventListener("settings-bindings-updated", refreshBinding);
    window.addEventListener("user-identities-updated", refreshBinding);
    return () => {
      window.removeEventListener("settings-bindings-updated", refreshBinding);
      window.removeEventListener("user-identities-updated", refreshBinding);
    };
  }, []);
  const bindingCheck = useMemo(() => {
    void bindingTick;
    return checkReverseCharacterBinding(activeCharId, inspectedScope);
  }, [activeCharId, inspectedScope, bindingTick]);
  useEffect(() => { let live = true; void getThemeAssetMap([theme.wallpaperAssetId, ...(["chat","xiaohongshu","shopping","reading"] as const).map(app=>theme.iconSkins[app])].filter((id): id is string => !!id)).then(value => { if (live) setAssets(value); }); return () => { live = false; }; }, [theme]);
  useEffect(() => { if (!run.toast) return; const timer = setTimeout(() => run.setToast(""), 2600); return () => clearTimeout(timer); }, [run.toast]);
  useEffect(()=>{
    if(run.running)started.current=true;
    if(started.current&&!run.running&&run.session&&!finished.current){finished.current=true;onFinished?.(loadReverseSession(run.session.id, false)??run.session);}
  },[run.running,run.session,onFinished]);
  useEffect(()=>{
    if(!run.session||!run.running||!host.current||panel||replayId)return;
    const capture=new AbortController();
    const id=run.session.id,at=Date.now()-Date.parse(run.session.createdAt);
    const cancel=bgSetTimeout(()=>{
      if(captureBusy.current||capture.signal.aborted)return;
      const content=host.current?.querySelector('.rp-phone-content');if(!content)return;
      captureBusy.current=true;
      const copy=content.cloneNode(true) as HTMLElement;
      const source=[...content.querySelectorAll<HTMLElement>('*')],targets=[...copy.querySelectorAll<HTMLElement>('*')];
      source.forEach((el,i)=>{if(el.scrollTop)targets[i]?.setAttribute('data-rp-scroll-top',String(el.scrollTop));});
      void freezeReverseFrame(copy.innerHTML,capture.signal).then(html=>appendReverseReplay(id,{at,html,speech:run.speech,loading:run.loading,app:run.screen.app,touch:run.touch})).catch(error=>{if(!isAbortError(error))console.warn("查岗回放画面保存失败，文字记录仍保留",error);}).finally(()=>{captureBusy.current=false;});
    },650);
    return ()=>{cancel();capture.abort();};
  },[run.screen,run.speech,run.loading,run.running,run.session?.id,panel,replayId]);
  const replayRecord = useMemo(() => replayId ? loadReverseSession(replayId) : null, [replayId]);
  if(replayRecord && (replayRecord.scope.key===scope.key || replayRecord.id===initialReplayId))return <ReversePhoneReplay record={replayRecord} onClose={()=>setReplayId(undefined)}/>;
  async function close() { await run.stop(); onClose(); }
  async function openPanel(value: "settings" | "history") { if (run.running) await run.stop(); setPanel(value); }
  const back = () => run.setScreen({ app: "desktop" });
  const resumable = run.session && ["paused", "running"].includes(run.session.status) && !run.running;
  return <div className="rp-app" aria-label="我的手机 · 反查岗">
    {panel === "settings" ? <ReversePhoneSettings scope={scope} initialCharacterId={run.characterId} onHistory={()=>setPanel("history")} onClose={() => setPanel(null)} />
      : panel === "browser" ? <UserBrowser scope={scope} initialCharacterId={run.characterId} onClose={() => setPanel(null)} onSettings={() => setPanel("settings")} />
        : panel === "history" ? <ReversePhoneHistory scope={scope} initialCharacterId={initialPanel==="history"?initialCharacterId:undefined} onClose={()=>{if(initialReplayId&&initialPanel==="history")onClose();else setPanel(null);}} onReplay={setReplayId} onResume={id=>{void run.restore(id);setPanel(null);}}/>
          : <>
            <header className="rp-top"><button onClick={() => void close()} aria-label="关闭我的手机"><ChevronLeft size={20} /></button><span>{run.running ? `${character?.name ?? "Ta"}正在查岗` : "我的手机"}</span><div><button onClick={() => void openPanel("history")} aria-label="查手机记录" className="rp-history-entry"><History size={18} />{records.some(isReverseRecordUnread)&&<span className="rp-unread-dot" role="img" aria-label="有未查看的查岗记录"/>}</button><button onClick={() => void openPanel("settings")} aria-label="反查岗设置" title={run.running ? "结束查岗并打开设置" : "反查岗设置"}><Settings size={18} /></button></div></header>
            <div ref={host} className={`rp-stage ${run.screen.app === "desktop" ? "is-desktop" : ""}`}>
              <div className="rp-phone-content" inert={run.running || !!resumable}>
                {run.screen.app === "desktop" ? <div className="rp-desktop">
                  {theme.wallpaperAssetId && assets[theme.wallpaperAssetId] && <div className="rp-wallpaper" style={{ backgroundImage: `url(${assets[theme.wallpaperAssetId]})`, backgroundPosition: `${theme.wallpaperX}% ${theme.wallpaperY}%`, backgroundSize: "cover", transform: `scale(${theme.wallpaperScale / 100})`, filter: `blur(${theme.wallpaperBlur}px)`, opacity: theme.wallpaperOpacity }} />}
                  <div className="rp-owner"><Avatar src={inspectedScope.userAvatar} name={inspectedScope.userName} /><h2>{inspectedScope.userName}的手机</h2><p>{run.running ? run.session?.origin === "stealth" ? "角色正在自主查看" : "正在共享屏幕" : "邀请角色来看看你的手机"}</p></div>
                  <div className="rp-app-grid">
                    {(Object.keys(REVERSE_APPS) as ReverseApp[]).map(app => {
                      const Icon = app === "favorites" ? null : ICONS[app];
                      const skin = app === "chat" || app === "xiaohongshu" || app === "shopping" || app === "reading" ? theme.iconSkins[app] : undefined;
                      return (
                        <button className={`rp-app-icon rp-icon-${app}`} data-rp-target={`app:${app}`} key={app}
                          onClick={() => {
                            if (app === "browser") setPanel("browser");
                            else if (app === "xiaohongshu") {
                              if (!bindingCheck.ok) {
                                run.setToast(bindingCheck.reason || "该角色未绑定到当前用户，请先切回对应用户或在绑定设置中修改。");
                                return;
                              }
                              run.setScreen({ app: "xiaohongshu" });
                            } else if (app === "favorites" || app === "mail" || app === "shopping" || app === "wallet" || app === "finance") {
                              run.setScreen({ app });
                            } else {
                              run.setToast("选择已绑定当前用户的角色后，点击下方开始查岗。小红书、邮箱、购物、钱包、金融中心与浏览器可直接进入。");
                            }
                          }}>
                          {Icon ? (
                            <span>{skin && assets[skin] ? <img src={assets[skin]} alt="" /> : <Icon size={29} strokeWidth={1.7} />}</span>
                          ) : (
                            <span className="icon-glyph-box" aria-hidden><IconGlyph id="favorites" className="icon-glyph" /></span>
                          )}
                          <b>{REVERSE_APPS[app]}</b>
                        </button>
                      );
                    })}
                  </div>
                  {!run.running && <p className="rp-desktop-tip">应用权限在右上角设置中配置</p>}
                </div> : <InspectionPage scope={inspectedScope} characterId={run.session?.characterId ?? run.characterId} screen={run.screen} onScreen={run.setScreen} onBack={back} onToast={run.setToast} background={background} />}
              </div>
              {run.running && <div className="rp-control-shield" onPointerDown={event => { event.preventDefault(); run.setToast("手机正在被他控制～"); }} />}
              {run.running && settings.showTouch && run.touch.visible && <span aria-hidden className={`rp-touch ${run.touch.pressed ? "is-pressed" : ""}`} style={{ transform: `translate(${run.touch.x - 14}px, ${run.touch.y - 14}px)` }} />}
              {(run.loading || run.speech) && <div className="rp-reaction" role="status"><Avatar src={character?.avatar} name={character?.name ?? "Ta"} /><div className="rp-bubble">{run.speech || <><span className="rp-dots"><i /><i /><i /></span><small>{run.loading}</small></>}</div></div>}
              {run.toast && <div className="rp-toast" role="status">{run.toast}</div>}
            </div>
            <footer className="rp-bottom">
              {run.running ? <div className="rp-actions"><button onClick={() => void run.skip(true)}>不要看这个</button><button className="rp-primary" onClick={() => void run.stop()}>抢回手机</button></div>
                : resumable ? <><p className="rp-muted">{run.error || "上次查岗已暂停，已完成的操作会保留。"}</p><div className="rp-actions"><button className="rp-primary" disabled={!bindingCheck.ok} onClick={() => void run.execute()}>{run.error ? "重试这部分" : "继续查岗"}</button><button onClick={() => void run.skip()}>跳过这部分</button><button onClick={() => void run.stop()}>结束查岗</button></div>{!bindingCheck.ok && bindingCheck.reason && <p className="rp-binding-alert" role="alert">{bindingCheck.reason}</p>}</>
                  : <><label className="rp-role-picker"><Avatar src={character?.avatar} name={character?.name ?? "Ta"} /><select aria-label="查岗角色" value={run.characterId} onChange={event => run.setCharacterId(event.target.value)}>{characters.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select><button className="rp-primary" disabled={!character || !bindingCheck.ok} onClick={() => void run.start()}>请他查岗</button></label>{!bindingCheck.ok && bindingCheck.reason ? <p className="rp-binding-alert" role="alert">{bindingCheck.reason}</p> : run.error ? <p role="alert">{run.error}</p> : null}{!run.session && records.some(item => ["paused", "running"].includes(item.status)) && <button className="rp-muted" onClick={() => setPanel("history")}>查看未完成的查岗</button>}</>}
            </footer>
          </>}
  </div>;
}
