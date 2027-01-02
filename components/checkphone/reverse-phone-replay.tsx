"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { kvGet, kvUpdatePersisted } from "@/lib/kv-db";
import { REVERSE_PREFIX, markReverseRecordViewed, reverseRecordRevision } from "@/lib/reverse-phone-storage";
import { throwIfAborted } from "@/lib/abort-utils";
import DOMPurify from "dompurify";
import type { ReverseSession } from "@/lib/reverse-phone-types";

export function sanitizeReverseFrame(html:string) {
  return DOMPurify.sanitize(html,{FORBID_TAGS:["script","iframe","object","embed","audio","video","link","style","form"],FORBID_ATTR:["srcdoc","autoplay"]});
}
const REVERSE_REPLAY_IMAGE_OPTIONS = {
  maxSide: 960,
  quality: 0.78,
  targetMaxBytes: 180 * 1024,
  minSavingsRatio: 0.08,
} as const;

const frozenMedia=new Map<string,Promise<string>>();
async function freezeMedia(source:string) {
  const bytes=new TextEncoder().encode(source);
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))).map(byte=>byte.toString(16).padStart(2,"0")).join("");
  if(frozenMedia.has(hash))return frozenMedia.get(hash)!;
  const promise=(async()=>{
    const key=REVERSE_PREFIX+"media:"+hash;
    if(!kvGet(key)){
      const { blobToDataUrlSafe, compressRasterToWebp, dataUrlToBlobChunked } = await import("@/lib/storage-compression");
      let data=source;
      try{
        const rawBlob=source.startsWith("data:")
          ? dataUrlToBlobChunked(source, "image/png")
          : await fetch(source).then(response=>response.blob());
        const optimized=await compressRasterToWebp(rawBlob, REVERSE_REPLAY_IMAGE_OPTIONS).catch(()=>null);
        const finalBlob=optimized?.changed && optimized.blob.size>0 ? optimized.blob : rawBlob;
        if(!source.startsWith("data:") || (optimized?.changed && finalBlob.size>0)){
          data=await blobToDataUrlSafe(finalBlob);
        }
      }catch{
        if(!source.startsWith("data:")){
          data=await fetch(source).then(response=>response.blob()).then(blob=>blobToDataUrlSafe(blob));
        }
      }
      await kvUpdatePersisted(key,old=>old??data);
    }
    return "reverse-media://"+hash;
  })();
  frozenMedia.set(hash,promise);
  while(frozenMedia.size>32)frozenMedia.delete(frozenMedia.keys().next().value!);
  try{return await promise;}catch(error){frozenMedia.delete(hash);throw error;}
}
/** Media is saved once per source, separately from lightweight frame HTML and backups retain it. */
export async function freezeReverseFrame(html:string,signal?:AbortSignal) {
  throwIfAborted(signal);
  let result=sanitizeReverseFrame(html);
  const sources=new Set(result.match(/blob:[^"'()\s<>;]+|data:image\/[^"'()\s<>]+/g)??[]);
  for(const source of sources){throwIfAborted(signal);if(source.length<2000&&!source.startsWith("blob:"))continue;try{const ref=await freezeMedia(source);throwIfAborted(signal);result=result.split(source).join(ref);}catch(error){throwIfAborted(signal);result=result.split(source).join("");}}
  return result;
}
export function restoreReverseFrame(html:string) {
  return html.replace(/reverse-media:\/\/([a-f0-9]{64})/g,(_match,hash)=>kvGet(REVERSE_PREFIX+"media:"+hash)??"");
}
export function ReversePhoneReplay({record,onClose}:{record:ReverseSession;onClose:()=>void}) {
  const [readError,setReadError]=useState("");
  const revision=reverseRecordRevision(record);
  useEffect(()=>{let live=true;void markReverseRecordViewed(record).catch(()=>{if(live)setReadError("已读状态保存失败，回放不受影响。");});return()=>{live=false;};},[record.id,revision]);
  const [index,setIndex]=useState(0),[playing,setPlaying]=useState(true),[speed,setSpeed]=useState(1);
  const host=useRef<HTMLDivElement>(null),frames=record.replay??[],frame=frames[index];
  const html=frames.slice(0,index+1).reverse().find(entry=>entry.html)?.html??"";
  const cleanHtml=useMemo(()=>sanitizeReverseFrame(restoreReverseFrame(html)),[html]);
  useEffect(()=>{if(!playing||index>=frames.length-1)return;const wait=Math.max(250,Math.min(6000,(frames[index+1].at-frame.at)/speed));const timer=setTimeout(()=>setIndex(i=>i+1),wait);return()=>clearTimeout(timer);},[index,playing,speed,frames,frame]);
  useEffect(()=>{host.current?.querySelectorAll<HTMLElement>('[data-rp-scroll-top]').forEach(el=>{el.scrollTop=Number(el.dataset.rpScrollTop)||0;});},[frame]);
  const isMailProxyEvent = (text: string) => text.startsWith("[邮箱代回]");
  const isXhsProxyEvent = (text: string) => text.startsWith("[小红书代操作]");
  const mailProxyEvents = useMemo(() => record.events.filter(e => isMailProxyEvent(e.text)), [record.events]);
  const xhsProxyEvents = useMemo(() => record.events.filter(e => isXhsProxyEvent(e.text)), [record.events]);
  return <section className="rp-app" aria-label="查岗历史回放"><header className="rp-top"><button onClick={onClose}>返回</button><strong>历史回放 · {record.characterName}</strong><small>{new Date(record.createdAt).toLocaleString("zh-CN")}</small></header>
    {frame?<div className="rp-stage"><div ref={host} className="rp-phone-content" inert dangerouslySetInnerHTML={{__html:cleanHtml}}/>{frame.touch?.visible&&<span className={`rp-touch ${frame.touch.pressed?"is-pressed":""}`} style={{transform:`translate(${frame.touch.x-14}px,${frame.touch.y-14}px)`}}/>}{(frame.speech||frame.loading)&&<div className="rp-reaction"><span className="rp-avatar">{record.characterAvatar?<img src={record.characterAvatar} alt={record.characterName}/>:record.characterName.slice(0,1)}</span><div className="rp-bubble">{frame.speech||frame.loading}</div></div>}</div>:<main className="rp-scroll"><p className="rp-muted">这条旧记录没有画面快照，可查看当时的文字记录。</p>{record.events.map(e=>isMailProxyEvent(e.text)?<div className="rp-mail-proxy-card" key={e.id}><span className="rp-mail-proxy-badge">由 {record.characterName} 代回</span><p>{e.text.replace(/^\[邮箱代回\]\s*/, "")}</p></div>:isXhsProxyEvent(e.text)?<div className="rp-xhs-proxy-card" key={e.id}><span className="rp-xhs-proxy-badge">小红书操作 · {record.characterName}</span><p>{e.text.replace(/^\[小红书代操作\]\s*/, "")}</p></div>:<p className="rp-card" key={e.id}>{e.text}</p>)}</main>}
    <footer className="rp-bottom">{mailProxyEvents.length>0&&<div className="rp-mail-proxy-card rp-mail-proxy-summary"><span className="rp-mail-proxy-badge">由 {record.characterName} 代回邮件 · {mailProxyEvents.length} 封</span><p>{mailProxyEvents[0].text.replace(/^\[邮箱代回\]\s*/, "")}</p></div>}{xhsProxyEvents.length>0&&<div className="rp-xhs-proxy-card rp-mail-proxy-summary"><span className="rp-xhs-proxy-badge">{record.characterName} 操作了小红书 · {xhsProxyEvents.length} 项</span><p>{xhsProxyEvents[0].text.replace(/^\[小红书代操作\]\s*/, "")}</p></div>}<p className="rp-muted">仅回放，不重新执行操作。画面按关键变化保存，完整话语和操作保留在下方记录。</p>{readError&&<p role="alert">{readError}</p>}{!!frames.length&&<><input aria-label="回放进度" type="range" min={0} max={frames.length-1} value={index} onChange={e=>setIndex(Number(e.target.value))}/><div className="rp-actions"><button onClick={()=>{if(index>=frames.length-1){setIndex(0);setPlaying(true);}else setPlaying(v=>!v);}}>{index>=frames.length-1?"重新播放":playing?"暂停":"继续"}</button><select aria-label="回放倍速" value={speed} onChange={e=>setSpeed(Number(e.target.value))}>{[1,1.5,2,3].map(v=><option key={v} value={v}>{v}倍速</option>)}</select><span>{index+1}/{frames.length}</span></div></>}<details><summary>完整查看与操作记录</summary><div className="rp-replay-events">{record.events.map(e=>isMailProxyEvent(e.text)?<div className="rp-mail-proxy-card" key={e.id}><span className="rp-mail-proxy-badge">由 {record.characterName} 代回</span><p>{e.text.replace(/^\[邮箱代回\]\s*/, "")}</p></div>:isXhsProxyEvent(e.text)?<div className="rp-xhs-proxy-card" key={e.id}><span className="rp-xhs-proxy-badge">小红书操作 · {record.characterName}</span><p>{e.text.replace(/^\[小红书代操作\]\s*/, "")}</p></div>:<p key={e.id}>{e.text}</p>)}</div></details></footer>
  </section>;
}
