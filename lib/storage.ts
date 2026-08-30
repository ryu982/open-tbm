export type Hazard={id:string;name:string;level:'낮음'|'중간'|'높음';outcome:string;control:string;status:'미조치'|'진행중'|'완료'};
export type Photo={id:string;dataUrl:string;caption:string;include:boolean;source:string;capturedAt?:string;registeredAt?:string;captureTimeSource?:string;timeZone?:string;watermarkVersion?:string};
export type ContentSnapshot={id:string;category?:string;title:string;summary:string;reviewDate?:string;sourceOrg:string;sourceTitle:string;sourceUrl:string;version:string;disclaimer:string};
export type TBMLog={id:string;date:string;time:string;site:string;place:string;work:string;description:string;leader:string;attendees:string[];riskAssessment:boolean;hazards:Hazard[];checklist:Record<string,boolean>;topic:string;keyPoints:string;procedureChanges:string;incidents:string;comments:string;understanding:string;exercise:boolean;photos:Photo[];contentSnapshots?:ContentSnapshot[];status:'draft'|'completed';revision:number;createdAt:number;updatedAt:number;completedAt?:number};
const KEY='tbm-logs';
/** Read all locally stored records. Corrupt or unavailable storage is treated as empty. */
export function loadLogs():TBMLog[]{
  if(typeof window==='undefined')return [];
  try{
    const value=localStorage.getItem(KEY);
    if(!value)return [];
    const parsed=JSON.parse(value);
    return Array.isArray(parsed)?parsed as TBMLog[]:[];
  }catch{return []}
}
/** Persist records and report quota/privacy failures to the caller without throwing. */
export function saveLogs(logs:TBMLog[]):{ok:true}|{ok:false;error:unknown}{
  if(typeof window==='undefined')return {ok:false,error:new Error('브라우저 저장소를 사용할 수 없습니다.')};
  try{localStorage.setItem(KEY,JSON.stringify(logs));return {ok:true}}
  catch(error){return {ok:false,error}}
}
export function resetLogs(){if(typeof window!=='undefined'){try{localStorage.removeItem(KEY);localStorage.removeItem('tbm-daily-draft-v1')}catch{/* private mode */}}}
export function estimateStorageBytes(){
  if(typeof window==='undefined')return 0;
  try{return new Blob([localStorage.getItem(KEY)||'']).size}catch{return 0}
}
