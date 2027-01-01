"use client";
import { useState } from "react";
import { Play, RotateCcw, Trash2 } from "lucide-react";
import { deleteReverseSession, isReverseRecordUnread, markReverseRecordViewed } from "@/lib/reverse-phone-storage";
import { useReverseRecords } from "./use-reverse-records";
import { REVERSE_APPS, type ReverseScope } from "@/lib/reverse-phone-types";
export function ReversePhoneHistory({scope,initialCharacterId,onReplay,onResume,onClose}:{scope:ReverseScope;initialCharacterId?:string;onReplay:(id:string)=>void;onResume:(id:string)=>void;onClose:()=>void}) {
  const [character,setCharacter]=useState(initialCharacterId??"");
  const [error,setError]=useState("");
  const records=useReverseRecords(scope),people=[...new Map(records.map(record=>[record.characterId,record.characterName])).entries()];
  const handleDelete = (id: string) => {
    if (!window.confirm("删除这条查岗记录与回放画面？已写入角色短期记忆的内容会保留。")) return;
    setError("");
    void deleteReverseSession(id).catch(() => setError("删除查岗记录失败，请重试。"));
  };
  return <section className="rp-panel"><header className="rp-header"><button onClick={onClose}>返回</button><h2>查岗记录</h2><span/></header><main className="rp-scroll">
    <label>筛选角色<select aria-label="查岗记录角色" value={character} onChange={e=>setCharacter(e.target.value)}><option value="">全部角色</option>{people.map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label>
    {!records.some(r=>!character||r.characterId===character)&&<p className="rp-empty">还没有查岗记录</p>}
    {error&&<p role="alert">{error}</p>}
    {records.filter(r=>!character||r.characterId===character).map(record=>{const hasMailProxy=record.events.some(e=>e.text.startsWith("[邮箱代回]"));const hasXhsProxy=record.events.some(e=>e.text.startsWith("[小红书代操作]"));return <details className="rp-card" key={record.id} onToggle={event=>{if(event.currentTarget.open&&isReverseRecordUnread(record))void markReverseRecordViewed(record).catch(()=>setError("已读状态保存失败，请重新打开记录。"));}}><summary>{isReverseRecordUnread(record)&&<span className="rp-unread-dot" role="img" aria-label="未查看"/>}{record.characterName} · {new Date(record.createdAt).toLocaleString("zh-CN")}{hasMailProxy&&<span className="rp-mail-proxy-badge rp-mail-proxy-badge-inline">由 TA 代回邮件</span>}{hasXhsProxy&&<span className="rp-xhs-proxy-badge rp-mail-proxy-badge-inline">动了你的小红书</span>}<small>{record.origin==="stealth"?"偷偷查岗":record.origin==="dialogue"?"对话触发":"手动邀请"} · {({running:"已暂停，可继续",paused:"已暂停，可继续",stopped:"已结束",completed:"已完成"})[record.status]}</small></summary><p>{record.tasks.filter(task=>task.kind==="app"&&task.state==="done"&&task.app).map(task=>REVERSE_APPS[task.app!]).join("、")||"尚未完成应用查看"}</p>{record.events.map(e=>e.text.startsWith("[邮箱代回]")?<div className="rp-mail-proxy-card" key={e.id}><span className="rp-mail-proxy-badge">由 {record.characterName} 代回</span><p>{e.text.replace(/^\[邮箱代回\]\s*/, "")}</p></div>:e.text.startsWith("[小红书代操作]")?<div className="rp-xhs-proxy-card" key={e.id}><span className="rp-xhs-proxy-badge">小红书操作 · {record.characterName}</span><p>{e.text.replace(/^\[小红书代操作\]\s*/, "")}</p></div>:<p key={e.id}>{e.text}</p>)}<div className="rp-history-actions"><button type="button" className="rp-history-btn rp-history-btn-primary" onClick={()=>onReplay(record.id)}><Play size={13} />回放这次查岗</button>{["running","paused"].includes(record.status)&&<button type="button" className="rp-history-btn rp-history-btn-secondary" onClick={()=>onResume(record.id)}><RotateCcw size={13} />恢复这次查岗</button>}<button type="button" className="rp-history-btn rp-history-btn-danger" onClick={()=>handleDelete(record.id)}><Trash2 size={13} />删除记录</button></div></details>;})}
  </main></section>;
}
