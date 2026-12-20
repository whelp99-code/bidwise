import { WorkflowError } from '../domain/workflow.mjs';

const fail=()=>{throw new WorkflowError('VALIDATION_ERROR');};
const own=v=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.getPrototypeOf(v)===Object.prototype;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TYPES=['goods','service','construction','foreign'];
const STATUSES=['NEW','REVIEWING','INTERESTED','HOLD','PARTICIPATING','EXCLUDED','SUBMITTED','WON','LOST','CANCELLED'];
const OPEN=new Set(['NEW','REVIEWING','INTERESTED','HOLD']);
const ACTIVE=new Set([...OPEN,'PARTICIPATING','SUBMITTED']);
const QUEUES=['TODAY_DISCOVERED','MUST_REVIEW','RECOMMENDED','ADDITIONAL_REVIEW','EXCLUDED','DEADLINE_SOON','DEADLINE_UNKNOWN','UNASSIGNED'];
const SORTS=['DEADLINE_ASC','DEADLINE_DESC','AMOUNT_ASC','AMOUNT_DESC','FIRST_SEEN_DESC'];
const FIELDS=['keyword','workType','region','amountMin','amountMax','deadlineFrom','deadlineTo','eligibility','priority','status','assignee','freshness','favorite','queue','sort','limit'];
export const WORKSPACE_QUERY_FIELDS=Object.freeze([...FIELDS,'priorityBucket','workflowStatus','sourceFreshness']);
export function queryInstant(v,end=false){
  if(typeof v!=='string')fail();
  if(/^\d{4}-\d\d-\d\d$/.test(v)){
    const date=new Date(`${v}T00:00:00Z`);if(!Number.isFinite(+date)||date.toISOString().slice(0,10)!==v)fail();
    return new Date(+date-9*3600000+(end?86400000-1:0)).toISOString();
  }
  if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(v))fail();
  const date=new Date(v);if(!Number.isFinite(+date)||date.toISOString().slice(0,19)!==v.slice(0,19))fail();return date.toISOString();
}
export function normalizeWorkspaceFilters(input={}){
  if(!own(input)||Object.keys(input).some(k=>!WORKSPACE_QUERY_FIELDS.includes(k)))fail();const raw={...input};
  if(Object.hasOwn(raw,'limit')&&raw.limit===null)fail();
  for(const [alias,name]of [['priorityBucket','priority'],['workflowStatus','status'],['sourceFreshness','freshness']])if(Object.hasOwn(raw,alias)){if(Object.hasOwn(raw,name))fail();raw[name]=raw[alias];delete raw[alias];}
  const f=Object.fromEntries(FIELDS.map(k=>[k,raw[k]??null]));
  const text=(v,max)=>{if(typeof v!=='string'||!v.trim()||v.trim().length>max||/[\u0000-\u001f\u007f]/.test(v))fail();return v.trim();};
  for(const k of ['keyword','region'])if(f[k]!==null)f[k]=text(f[k],k==='keyword'?200:100);
  for(const [k,values]of Object.entries({workType:TYPES,eligibility:['PASS','FAIL','UNKNOWN'],priority:QUEUES.slice(1,4),status:STATUSES,freshness:['FRESH','STALE','UNKNOWN'],queue:QUEUES,sort:SORTS}))if(f[k]!==null&&!values.includes(f[k]))fail();
  for(const k of ['amountMin','amountMax'])if(f[k]!==null){if(typeof f[k]!=='number'&&(typeof f[k]!=='string'||!/^\d+(?:\.\d+)?$/.test(f[k])))fail();f[k]=Number(f[k]);if(!Number.isFinite(f[k])||f[k]<0||f[k]>Number.MAX_SAFE_INTEGER)fail();}
  for(const k of ['deadlineFrom','deadlineTo'])if(f[k]!==null)f[k]=queryInstant(f[k],k==='deadlineTo');
  if(f.amountMin!==null&&f.amountMax!==null&&f.amountMin>f.amountMax||f.deadlineFrom!==null&&f.deadlineTo!==null&&f.deadlineFrom>f.deadlineTo)fail();
  if(f.assignee!==null&&f.assignee!=='UNASSIGNED'&&(typeof f.assignee!=='string'||!UUID.test(f.assignee)))fail();
  if(f.favorite!==null){if(f.favorite==='true')f.favorite=true;if(f.favorite==='false')f.favorite=false;if(typeof f.favorite!=='boolean')fail();}
  if(f.limit===null)f.limit=50;if(typeof f.limit==='string'&&/^\d+$/.test(f.limit))f.limit=Number(f.limit);if(!Number.isInteger(f.limit)||f.limit<1||f.limit>100)fail();
  f.sort??='DEADLINE_ASC';return f;
}
export function validateContinuation(value){
  if(value===null)return null;
  if(!own(value)||Object.keys(value).sort().join(',')!=='anchor,evaluationAt,fingerprint'||typeof value.fingerprint!=='string'||!/^[0-9a-f]{64}$/.test(value.fingerprint))fail();
  const a=value.anchor;if(!own(a)||Object.keys(a).sort().join(',')!=='amount,deadline,firstSeenAt,id,score'||typeof a.id!=='string'||!a.id||a.id.length>200||a.id.includes('\0'))fail();
  for(const k of ['deadline','firstSeenAt'])if(a[k]!==null&&queryInstant(a[k])!==a[k])fail();
  if(a.firstSeenAt===null)fail();for(const k of ['amount','score'])if(a[k]!==null&&(typeof a[k]!=='number'||!Number.isFinite(a[k])||a[k]<0))fail();
  if(a.score!==null&&a.score>100)fail();return {...value,evaluationAt:queryInstant(value.evaluationAt)};
}
export const queryAnchor=item=>({id:item.id,deadline:item.official.deadline,score:item.derived.score,amount:item.official.amount,firstSeenAt:item.source.firstSeenAt});
const lexical=(a,b)=>a===b?0:a<b?-1:1;
const compareValue=(a,b,direction=1)=>a===b?0:a===null?1:b===null?-1:lexical(a,b)*direction;
export function compareAnchors(a,b,sort='DEADLINE_ASC'){
  const [field,direction]=sort.startsWith('AMOUNT')?['amount',sort.endsWith('DESC')?-1:1]:sort==='FIRST_SEEN_DESC'?['firstSeenAt',-1]:['deadline',sort.endsWith('DESC')?-1:1];
  return compareValue(a[field],b[field],direction)||(field==='deadline'?compareValue(a.score,b.score,-1):0)||lexical(a.id,b.id);
}
const kstDay=v=>new Date(new Date(v).getTime()+9*3600000).toISOString().slice(0,10);
export function classifyWorkspaceTender(item,evaluationAt){
  const now=+new Date(evaluationAt),o=item.official,s=item.internal,score=item.derived.score,eligibility=item.derived.eligibility;
  const future=o.deadline!==null&&+new Date(o.deadline)>now,age=o.collectedAt===null?null:now-new Date(o.collectedAt).getTime();
  const priority=!OPEN.has(s.status)?null:future&&eligibility==='PASS'&&score!==null&&score>=80?'MUST_REVIEW':future&&eligibility==='PASS'&&score!==null&&score>=65?'RECOMMENDED':'ADDITIONAL_REVIEW';
  const queues=[];if(item.source.firstSeenAt<=evaluationAt&&kstDay(item.source.firstSeenAt)===kstDay(evaluationAt))queues.push('TODAY_DISCOVERED');
  if(OPEN.has(s.status))queues.push(priority);if(s.status==='EXCLUDED')queues.push('EXCLUDED');
  if(future&&new Date(o.deadline).getTime()-now<=72*3600000&&!['EXCLUDED','CANCELLED'].includes(s.status))queues.push('DEADLINE_SOON');
  if(ACTIVE.has(s.status)&&o.deadline===null)queues.push('DEADLINE_UNKNOWN');
  if(ACTIVE.has(s.status)&&s.assigneeId===null)queues.push('UNASSIGNED');
  return {priority,queues,freshness:age===null||age<0?'UNKNOWN':age<=6*3600000?'FRESH':'STALE',workType:({'용역':'service','물품':'goods','공사':'construction','외자':'foreign'})[o.category]??null};
}
export function matchesWorkspaceTender(item,classification,f,regions=null){
  const o=item.official,s=item.internal,c=classification;
  if(f.keyword!==null&&![o.title,o.agency,o.noticeNumber].some(v=>typeof v==='string'&&v.toLocaleLowerCase('ko-KR').includes(f.keyword.toLocaleLowerCase('ko-KR'))))return false;
  if(f.workType!==null&&c.workType!==f.workType||f.status!==null&&s.status!==f.status||f.eligibility!==null&&item.derived.eligibility!==f.eligibility||f.priority!==null&&c.priority!==f.priority||f.freshness!==null&&c.freshness!==f.freshness||f.favorite!==null&&s.favorite!==f.favorite||f.queue!==null&&!c.queues.includes(f.queue))return false;
  if(f.assignee!==null&&(f.assignee==='UNASSIGNED'?s.assigneeId!==null:s.assigneeId!==f.assignee))return false;
  if(f.amountMin!==null&&(o.amount===null||o.amount<f.amountMin)||f.amountMax!==null&&(o.amount===null||o.amount>f.amountMax))return false;
  if(f.deadlineFrom!==null&&(o.deadline===null||o.deadline<f.deadlineFrom)||f.deadlineTo!==null&&(o.deadline===null||o.deadline>f.deadlineTo))return false;
  if(f.region!==null&&(!regions||regions.status!=='READY'||!regions.snapshot?.items.some(r=>r.prtcptPsblRgnNm?.includes(f.region))))return false;
  return true;
}
export function createWorkspaceAccumulator(filters,evaluationAt,anchor=null){
  const cards=Object.fromEntries(QUEUES.map(k=>[k,0])),distribution=Object.fromEntries(TYPES.map(k=>[k,0])),freshness={FRESH:0,STALE:0,UNKNOWN:0};
  const page=[],queue=[];let total=0,evaluationPending=0,anchorSeen=anchor===null;
  const retain=(rows,item,limit,sort)=>{rows.push(item);rows.sort((a,b)=>compareAnchors(queryAnchor(a),queryAnchor(b),sort));if(rows.length>limit)rows.pop();};
  return {
    add(item,regions=null){const c=classifyWorkspaceTender(item,evaluationAt);if(!matchesWorkspaceTender(item,c,filters,regions))return;
      total++;for(const k of c.queues)cards[k]++;if(c.workType)distribution[c.workType]++;freshness[c.freshness]++;if(item.derived.score===null)evaluationPending++;
      if(ACTIVE.has(item.internal.status)&&(item.official.deadline===null||item.official.deadline>evaluationAt))retain(queue,item,10,'DEADLINE_ASC');
      const tuple=queryAnchor(item);if(anchor&&tuple.id===anchor.id){if(!Object.keys(tuple).every(k=>tuple[k]===anchor[k]))throw new WorkflowError('STALE_SOURCE');anchorSeen=true;}
      if(!anchor||compareAnchors(tuple,anchor,filters.sort)>0)retain(page,item,filters.limit+1,filters.sort);
    },
    finish(){if(!anchorSeen)throw new WorkflowError('STALE_SOURCE');const items=page.slice(0,filters.limit);return {items,total,nextAnchor:page.length>filters.limit?queryAnchor(items.at(-1)):null,aggregate:{total,cards,todayQueue:queue,workTypeDistribution:distribution,evaluationPending,freshnessCounts:freshness}};}
  };
}
