import { collectStoryImageProducts } from "./generated-image-products";
import { contentImageStorageKeys, imageBackupCandidates, imagePathParent, imageToken, type ImageCandidate, type ImageTarget } from "./image-backup-sources";
import type { SourceBackup } from "./data-management/types";

export type ContentImagePlan = { candidates:ImageCandidate[]; media:Set<string>; theme:Set<string>; protectedMedia:Set<string> };
export const keepResidentImage = (plan:ContentImagePlan|undefined,db:string,store:string,value:any) => Boolean(plan&&db==="AiPhoneMediaCacheDB"&&store==="entries"&&plan.protectedMedia.has(value.id)&&value.mediaCategory==="image");
export async function makeContentImagePlan():Promise<ContentImagePlan> {
  await collectStoryImageProducts();
  const candidates=await imageBackupCandidates();
  return {candidates,...contentImageStorageKeys(candidates)};
}
/** Preserve references and record IDs; only image bytes move to the supplementary package. */
export function prepareContentImageRecord(plan:ContentImagePlan,db:string,store:string,value:any):any {
  if(db==="AiPhoneMediaCacheDB"&&store==="entries"&&plan.media.has(value.id)&&value.mediaCategory==="image")return {...value,blob:new Blob([],{type:value.mimeType})};
  if(db==="ai_phone_theme_db_v1"&&store==="assets"&&plan.theme.has(value.id))return {...value,dataUrl:"",blob:undefined};
  patchInline(plan,{type:"idb",db,store,key:String(value.id??value.characterId)},value);
  return value;
}
function patchInline(plan:ContentImagePlan,target:ImageTarget,value:any) {
  for(const binding of plan.candidates)if(binding.inline&&JSON.stringify(binding.target)===JSON.stringify(target)) {
    const location=imagePathParent(value,binding.path);
    if(location&&location.parent[location.key]===binding.originalRef) {
      location.parent.imageBackupRefs={...location.parent.imageBackupRefs,[location.key]:imageToken(binding)};
      location.parent[location.key]="";
    }
  }
}
export function prepareContentImageKv(plan:ContentImagePlan,payload:SourceBackup):SourceBackup {
  if(payload.type==="indexeddb")return payload;
  return {...payload,records:payload.records.map(record=>{
    if(!plan.candidates.some(binding=>binding.inline&&binding.target.type==="kv"&&binding.target.key===record.key))return record;
    try{const value=JSON.parse(record.value);patchInline(plan,{type:"kv",key:record.key},value);return {...record,value:JSON.stringify(value)};}catch{return record;}
  })};
}
