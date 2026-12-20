import {readFileSync,openSync,closeSync,fstatSync,realpathSync,constants} from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {ENDPOINTS,inspectPortalPayload,reportVerdicts,qualityReport} from './procurement-smoke.mjs';
import {validateOpenApiReport} from './verify-openapi.mjs';
import {sanitizeLiveItem,normalizeLiveItem} from '../src/server/ingestion/live-normalize.mjs';
const fail=()=>{throw Error('SNAPSHOT_PROFILE_INVALID');};
const hash=v=>createHash('sha256').update(v).digest('hex');
const allowed=new Map(ENDPOINTS.map((e,index)=>[e.id,{...e,rawFile:String(index+1).padStart(2,'0')+'-'+e.id+'.json'}]));
const read=(root,name)=>{const file=path.join(root,name);let fd;try{fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);const stat=fstatSync(fd);if(!stat.isFile()||stat.size>4_000_000)fail();const bytes=readFileSync(fd);if(bytes.length>4_000_000)fail();return {data:JSON.parse(bytes),sha256:hash(bytes)};}finally{if(fd!==undefined)closeSync(fd);}};
export function profileProcurementSnapshot(root){
 root=realpathSync(root);
 const saved=read(root,'report.json'),report=validateOpenApiReport(saved.data),data=[],sources=[{file:'report.json',sha256:saved.sha256}],endpoints=[];
 if(report.endpoints.length>allowed.size||new Set(report.endpoints.map(e=>e.id)).size!==report.endpoints.length)fail();
 for(const record of report.endpoints){const endpoint=allowed.get(record.id);if(!endpoint||endpoint.service!==record.service||endpoint.registryId!==record.registryId)fail();let items=[];
  if(record.status==='PASS'){if(record.rawFile!==endpoint.rawFile)fail();const raw=read(root,record.rawFile),parsed=inspectPortalPayload(raw.data);items=parsed.items;if(items.length!==record.returnedItems||parsed.totalCount!==record.totalCount||items.length>100)fail();sources.push({file:record.rawFile,sha256:raw.sha256});}
  data.push({endpoint,record,items});let normalized=0,normalizationFailed=0,missingDeadline=0,missingSourceTime=0,missingAmount=0,missingNoticeReference=0;const times=[];
  if(endpoint.id!=='opening-detail')for(const item of items){try{const safe=sanitizeLiveItem(item,{serviceKey:'SNAPSHOT_ALREADY_SECRET_REDACTED'}),n=normalizeLiveItem(safe,{operationId:endpoint.id,fetchedAt:report.generatedAt});normalized++;if(n.kind==='tender'&&!n.deadline)missingDeadline++;if(!n.sourceAsOf)missingSourceTime++;else times.push(n.sourceAsOf);if(n.amount===null)missingAmount++;if(n.kind==='contract'&&!n.noticeNo)missingNoticeReference++;}catch{normalizationFailed++;}}
  times.sort();const q=qualityReport([{endpoint,record,items}]),section=endpoint.id==='opening-detail'?q.opening:q[endpoint.service],duplicateRows=section.duplicateKeys.reduce((n,d)=>n+d.count-1,0);
  endpoints.push({id:endpoint.id,service:endpoint.service,registryId:endpoint.registryId,status:record.status,rows:items.length,totalCount:record.totalCount??null,normalized:endpoint.id==='opening-detail'?null:normalized,normalizationFailed:endpoint.id==='opening-detail'?null:normalizationFailed,duplicateGroups:section.duplicateKeys.length,duplicateExcessRows:duplicateRows,duplicateExcessRate:items.length?duplicateRows/items.length:null,coverage:section.coverage,missingDeadline,missingSourceTime,missingAmount,missingNoticeReference,sourceAsOfMin:times[0]??null,sourceAsOfMax:times.at(-1)??null});
 }
 const v=reportVerdicts(data),core=endpoints.filter(e=>e.id!=='opening-detail');return {generatedAt:report.generatedAt,profiledAt:new Date().toISOString(),window:report.window,requestBudget:report.requestBudget,serviceAccess:v.serviceAccess,envelopeContract:v.envelopeContract,qualityVerdict:v.quality.verdict,linkage:v.linkage,sampleAtLeastTenPerCoreEndpoint:core.length===5&&core.every(e=>e.status==='PASS'&&e.rows>=10),endpoints,sources,limitations:['Two KST calendar dates, not a full rolling 48-hour period','Bounded first-page samples; observed row counts are per endpoint and do not establish population coverage','Opening participants are not final-award rows','No missing-parent conclusion from non-overlap of independently dated samples','Contract reference has no verified notice order','Production normalization inspected offline, not ingested into shared runtime','No raw recipient/contact/company identifiers in this aggregate output']};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){try{if(process.argv.length!==3)fail();console.log(JSON.stringify(profileProcurementSnapshot(path.resolve(process.argv[2])),null,2));}catch{console.error('SNAPSHOT_PROFILE_INVALID');process.exitCode=1;}}
