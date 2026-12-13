import JSZip from "jszip";
import { kvGet, kvUpdatePersisted } from "./kv-db";
import { loadMediaBlob } from "./media-cache-storage";
import { getThemeAssetBlob, getThemeAssetDataUrl } from "./theme-storage";
import { sha256BlobHex } from "./sha256-stream";
import { collectStoryImageProducts } from "./generated-image-products";
import { openImageRecordDb, readImageRecords, updateImageRecord } from "./image-backup-records";
import { DEFAULT_IMAGE_SELECTION, IMAGE_BACKUP_MODULES, imageBackupCandidates, imagePathParent, validImageBinding,
  type ImageBackupModule, type ImageBackupSelection, type ImageBinding, type ImageCandidate } from "./image-backup-sources";
export { DEFAULT_IMAGE_SELECTION, IMAGE_BACKUP_MODULES };
export type { ImageBackupSelection, ImageBackupModule };

export const IMAGE_RESTORE_DB = "AiPhoneImageRestoreDB";
export const IMAGE_RESTORED_EVENT = "image-backup-restored";
type ImageEntry = { hash: string; mimeType: string; size: number; bindings: ImageBinding[] };
export type ImagePackage = { format: "ai-phone-image-backup"; version:1; createdAt:string; selection:ImageBackupSelection; images:ImageEntry[] };
export type ImageScan = { count:number; bytes:number; missing:number; modules:Record<ImageBackupModule,number>; package:ImagePackage };
export type ImageImportResult = { restored:number; skipped:number; pending:number; errors:string[] };

export async function loadBackupImage(ref: string, storage: ImageBinding["storage"] = "media"): Promise<Blob | null> {
  if(ref.startsWith("pending-image://")) {
    const db=await openImageRecordDb(IMAGE_RESTORE_DB);if(!db)return null;
    try{return await new Promise<Blob|null>((resolve,reject)=>{const request=db.transaction("pending","readonly").objectStore("pending").get(ref.slice(16));request.onsuccess=()=>resolve(request.result?.blob??null);request.onerror=()=>reject(request.error);});}finally{db.close();}
  }
  if (ref.startsWith("image-backup://")) return null;
  if (ref.startsWith("media-store://")) return (await loadMediaBlob(ref))?.blob ?? null;
  if (!/^(?:https?:|data:|blob:|\/)/i.test(ref)) {
    const assetId = ref.replace(/^(?:asset|theme-asset):\/\//,"");
    const directBlob = await getThemeAssetBlob(assetId);
    if (directBlob?.size) return directBlob;
    const data = await getThemeAssetDataUrl(assetId);
    if (data) return (await fetch(data)).blob();
    if (storage === "theme") return null;
    return (await loadMediaBlob(ref))?.blob ?? null;
  }
  const signal = AbortSignal.timeout(20000);
  let response: Response;
  try { response = await fetch(ref,{signal,credentials:"omit"}); if (!response.ok) throw new Error("无法读取图片"); }
  catch(error) {
    if (!/^https?:\/\//.test(ref) || signal.aborted) throw error;
    response = await fetch("/api/image-generation/download",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({url:ref}),signal});
  }
  return response.ok ? response.blob() : null;
}

/** Scan references first, then read and hash each distinct original one at a time. */
export async function scanImageBackup(selection: ImageBackupSelection = DEFAULT_IMAGE_SELECTION,
  consume?: (entry:ImageEntry, blob:Blob) => Promise<void>, progress?: (done:number,total:number) => void): Promise<ImageScan> {
  await collectStoryImageProducts();
  const candidates = await imageBackupCandidates(selection), refs = new Map<string,ImageCandidate[]>();
  for (const candidate of candidates) { const ref=candidate.lookupRef||candidate.originalRef,list = refs.get(ref) ?? []; list.push(candidate); refs.set(ref,list); }
  const images = new Map<string,ImageEntry>(), modules = {facing:new Set<string>(),story:new Set<string>(),dwelling:new Set<string>(),chat:new Set<string>()};
  let missing=0,done=0,bytes=0;
  for (const [ref,bindings] of refs) {
    let blob:Blob|null=null,hash="";
    try {
      blob=await loadBackupImage(ref,bindings[0].storage);
      if(blob?.size&&blob.type.startsWith("image/"))hash=await sha256BlobHex(blob);
    }catch{ /* Missing originals are reported, not invented from descriptions. */ }
    if(!blob?.size||!hash){missing++;progress?.(++done,refs.size);continue;}
    const existing=images.get(hash),locations=bindings.map(({originalRef,lookupRef,...binding})=>binding);
    if(existing)existing.bindings.push(...locations);
    else {
      const entry={hash,mimeType:blob.type,size:blob.size,bindings:locations};
      // Packaging failures must abort, rather than produce a manifest with missing files.
      await consume?.(entry,blob);images.set(hash,entry);bytes+=blob.size;
    }
    bindings.forEach(binding=>modules[binding.module].add(hash));
    progress?.(++done,refs.size);
  }
  return { count:images.size,bytes,missing,modules:Object.fromEntries(Object.entries(modules).map(([key,value])=>[key,value.size])) as ImageScan["modules"],
    package:{format:"ai-phone-image-backup",version:1,createdAt:new Date().toISOString(),selection,images:[...images.values()]} };
}

export async function appendImagePackage(zip:JSZip, selection:ImageBackupSelection, written = new Set<string>(), progress?: (done:number,total:number)=>void) {
  let addedBytes=0;
  const scan = await scanImageBackup(selection,async(entry,blob)=>{
    if (written.has(entry.hash)) return;
    written.add(entry.hash); addedBytes+=blob.size; zip.file(`media/${entry.hash}.bin`,blob,{compression:"STORE"});
  },progress);
  const json = JSON.stringify(scan.package);
  zip.file("image-manifest.json",new Blob([json],{type:"application/json"}));
  return {scan,addedBytes:addedBytes+new TextEncoder().encode(json).length};
}
export async function createImageBackup(selection:ImageBackupSelection, progress?: (done:number,total:number)=>void) {
  const zip=new JSZip(), {scan}=await appendImagePackage(zip,selection,new Set(),progress);
  const {generateZipBlob}=await import("./data-management/backup");
  return {blob:await generateZipBlob(zip),scan};
}

function validPackage(value:any): value is ImagePackage {
  return value?.format === "ai-phone-image-backup" && value.version === 1 && Array.isArray(value.images)
    && value.images.every((entry:any)=>/^[a-f0-9]{64}$/.test(entry?.hash) && typeof entry.mimeType === "string" && entry.mimeType.startsWith("image/")
      && Number.isFinite(entry.size) && entry.size>0 && Array.isArray(entry.bindings) && entry.bindings.length && entry.bindings.every(validImageBinding));
}
const dataUrl = (blob:Blob):Promise<string> => new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result));reader.onerror=()=>reject(new Error("无法读取备份图片"));reader.readAsDataURL(blob);});
const parse=(raw:string|null)=>{try{return JSON.parse(raw||"null");}catch{return null;}};
const matchesGuard=(row:any,binding:ImageBinding)=>Object.entries(binding.guard??{}).every(([key,value])=>row?.[key]===value);

async function targetRow(binding:ImageBinding) {
  if(binding.target.type==="kv")return parse(kvGet(binding.target.key));
  const target=binding.target,db=await openImageRecordDb(target.db);if(!db)return undefined;
  try {
    if(!db.objectStoreNames.contains(target.store))return undefined;
    return await new Promise<any>((resolve,reject)=>{const request=db.transaction(target.store,"readonly").objectStore(target.store).get(target.key);request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
  } finally{db.close();}
}
async function saveImageAtRef(entry:ImageEntry,blob:Blob,binding:ImageBinding):Promise<string> {
  if(binding.storage==="inline")return dataUrl(blob);
  if(binding.storage==="theme") {
    const id=/^(?:https?:|data:|blob:|image-backup:)/.test(binding.ref)?`image_backup_${entry.hash}`:binding.ref.replace(/^(?:asset|theme-asset):\/\//,"");
    await getThemeAssetBlob(id); // initialize the known asset store if this is a new device
    const typedBlob = blob.type === entry.mimeType ? blob : blob.slice(0, blob.size, entry.mimeType);
    await updateImageRecord("ai_phone_theme_db_v1","assets",id,current=>(current?.blob?.size||current?.dataUrl?.startsWith("data:image/"))?current:{...current,id,type:current?.type||"facing_media",mimeType:entry.mimeType,dataUrl:"",blob:typedBlob,contentHash:entry.hash,updatedAt:binding.at||new Date().toISOString()});
    return binding.ref.startsWith("asset://")?`asset://${id}`:binding.ref.startsWith("theme-asset://")?`theme-asset://${id}`:id;
  }
  const ref=entry.bindings.find(item=>item.storage==="media"&&item.ref.startsWith("media-store://"))?.ref||`media-store://image_backup_${entry.hash}`,id=ref.slice(14);
  await loadMediaBlob(ref); // initialize the media DB without ever replacing an existing picture
  await updateImageRecord("AiPhoneMediaCacheDB","entries",id,current=>current?.blob?.size?current:{id,blob,mimeType:entry.mimeType,mediaCategory:"image",createdAt:Date.parse(binding.at)||Date.now()});
  return ref;
}
async function updateImageCache(binding:ImageBinding,row:any) {
  if(binding.target.type!=="idb"||!row)return;
  if(binding.target.db==="AiPhoneStoryDB") (await import("./story-storage")).refreshStoryImageRecord(row);
  if(binding.target.db==="AiPhoneChatDB") (await import("./chat-storage")).refreshChatImageRecord(row);
  if(binding.target.db==="AiPhoneMomentsDB") (await import("./moments-storage")).refreshMomentImageRecord(row);
  if(binding.target.db==="AiPhoneDwellingDB") (await import("./dwelling-storage")).refreshDwellingImageRecord(row);
}

async function restoreEntry(entry:ImageEntry,blob:Blob) {
  const pending:ImageBinding[]=[];let restored=false,skipped=false;
  for(const binding of entry.bindings) {
    const before=await targetRow(binding), location=matchesGuard(before,binding)?imagePathParent(before,binding.path):null;
    if(!location){pending.push(binding);continue;}
    const previous=location.parent[location.key];
    if(previous && previous!==binding.ref){skipped=true;continue;}
    if(previous===binding.ref && !binding.inline && !/^(?:https?:|blob:|image-backup:)/.test(previous)) {
      const existing=await loadBackupImage(previous,binding.storage).catch(()=>null);
      if(existing?.size){skipped=true;continue;}
    }
    const ref=await saveImageAtRef(entry,blob,binding);let applied=false;
    const patch=(current:any)=>{
      const where=matchesGuard(current,binding)?imagePathParent(current,binding.path):null;
      if(!where)return undefined;
      if(where.parent[where.key] && where.parent[where.key]!==binding.ref)return undefined;
      where.parent[where.key]=ref;
      if(where.parent.imageBackupRefs)delete where.parent.imageBackupRefs[where.key];
      applied=true;return current;
    };
    let saved:any;
    if(binding.target.type==="kv") {
      await kvUpdatePersisted(binding.target.key,raw=>{const current=parse(raw);const next=patch(current);if(!next)throw new Error("图片对应位置已变化，请重试导入。");saved=next;return JSON.stringify(next);});
    }else saved=await updateImageRecord(binding.target.db,binding.target.store,binding.target.key,patch);
    if(applied){restored=true;await updateImageCache(binding,saved);}else pending.push(binding);
  }
  return {pending,restored,skipped};
}
type PendingImage={hash:string;blob:Blob;entry:ImageEntry};
async function retainPending(entry:ImageEntry,blob:Blob) {
  await updateImageRecord(IMAGE_RESTORE_DB,"pending",entry.hash,current=>{
    const bindings=new Map<string,ImageBinding>();
    for(const binding of [...(current?.entry?.bindings??[]),...entry.bindings])bindings.set(JSON.stringify(binding),binding);
    return {hash:entry.hash,blob,entry:{...entry,bindings:[...bindings.values()]}};
  },true);
}
export async function importImageBackup(blob:Blob):Promise<ImageImportResult> {
  const zip=await JSZip.loadAsync(blob);return importImagePackageZip(zip);
}
export async function importImagePackageZip(zip:JSZip, allowed?:Set<ImageBackupModule>):Promise<ImageImportResult> {
  const file=zip.file("image-manifest.json");if(!file)throw new Error("未找到图片专项备份，请选择图片专项文件或含图片专项的完整备份。");
  const manifest:unknown=JSON.parse(await file.async("string"));if(!validPackage(manifest))throw new Error("图片专项备份结构不正确，未导入。");
  const result:ImageImportResult={restored:0,skipped:0,pending:0,errors:[]};
  for(const original of manifest.images)try{
    const entry = allowed ? { ...original, bindings:original.bindings.filter(binding=>allowed.has(binding.module)) } : original;
    if(!entry.bindings.length)continue;
    const binary=zip.file(`media/${entry.hash}.bin`);if(!binary)throw new Error("缺少图片原文件");
    const image=(await binary.async("blob")).slice(0,entry.size,entry.mimeType);
    if(image.size!==entry.size||await sha256BlobHex(image)!==entry.hash)throw new Error("图片校验失败");
    const outcome=await restoreEntry(entry,image);
    if(outcome.restored)result.restored++;else if(outcome.skipped)result.skipped++;
    if(outcome.pending.length){await retainPending({...entry,bindings:outcome.pending},image);if(!outcome.restored&&!outcome.skipped)result.pending++;}
  }catch(error){result.errors.push(error instanceof Error?error.message:"图片导入失败");}
  if(typeof window!=="undefined")window.dispatchEvent(new Event(IMAGE_RESTORED_EVENT));
  return result;
}
export async function retryPendingImageImports():Promise<ImageImportResult> {
  const result:ImageImportResult={restored:0,skipped:0,pending:0,errors:[]};
  for(const row of await readImageRecords(IMAGE_RESTORE_DB,"pending"))try{
    const saved=row.value as PendingImage;if(!validPackage({format:"ai-phone-image-backup",version:1,images:[saved.entry]})){result.errors.push("待补图片记录损坏，已跳过。");continue;}
    if(await sha256BlobHex(saved.blob)!==saved.hash){result.errors.push("待补图片校验失败");continue;}
    const outcome=await restoreEntry(saved.entry,saved.blob);
    await updateImageRecord(IMAGE_RESTORE_DB,"pending",saved.hash,()=>outcome.pending.length?{...saved,entry:{...saved.entry,bindings:outcome.pending}}:null,true);
    if(outcome.restored)result.restored++;else if(outcome.skipped)result.skipped++;else result.pending++;
  }catch(error){result.errors.push(error instanceof Error?error.message:"自动补图失败");}
  if(result.restored&&typeof window!=="undefined")window.dispatchEvent(new Event(IMAGE_RESTORED_EVENT));
  return result;
}
