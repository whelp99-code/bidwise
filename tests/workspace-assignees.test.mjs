import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {hydrateWorkspaceAssignees} from '../src/server/db/postgres-workspace-assignees.mjs';
import {assigneeLabel,createReviewCues} from '../public/workspace-review-cues.js';
import {QA_TARGET,createDisposableQaDatabase} from '../scripts/lib/qa-workspace-guard.mjs';
import {createPostgresLiveRepository} from '../src/server/db/postgres-live.mjs';
import {createPostgresWorkspaceRepository} from '../src/server/db/postgres-workspace.mjs';
import {syncPostgres} from '../src/server/ingestion/postgres-sync.mjs';
import {initialWorkflow} from '../src/domain/workflow.mjs';
const org='11111111-1111-4111-8111-111111111111',other='22222222-2222-4222-8222-222222222222';
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const asOf='2026-09-10T00:00:00.000Z',item=value=>({internal:{assigneeId:value}});
test('retained rows use one scoped batched query; unassigned uses none; metadata does not mutate state',async()=>{
  let calls=0;const items=[item(id(1)),item(id(1)),item(null)];const before=items.map(x=>structuredClone(x.internal));
  const client={query:async(sql,args)=>{calls++;assert.match(sql,/m.organization_id=\$1/);assert.match(sql,/ANY\(\$2::uuid\[\]\)/);assert.deepEqual(args,[org,[id(1)]]);return {rows:[{id:id(1),active:true,role:'Analyst',user_exists:true,name:' QA 담당 '}]};}};
  await hydrateWorkspaceAssignees(client,{organizationId:org,items,asOf});assert.equal(calls,1);assert.deepEqual(items.map(x=>x.internal),before);
  assert.deepEqual(items[0].assignee,{id:id(1),name:'QA 담당',status:'ACTIVE',asOf});assert.equal(items[2].assignee.status,'UNASSIGNED');
  await hydrateWorkspaceAssignees(client,{organizationId:org,items:[item(null)],asOf});assert.equal(calls,1);
});
test('inactive, missing membership/user, unsupported role and invalid names never leak names',async()=>{
  const rows=[{id:id(1),active:false,role:'Reviewer',user_exists:true,name:'PRIVATE'},{id:id(2),active:true,role:'System',user_exists:true,name:'PRIVATE'},{id:id(3),active:true,role:'Admin',user_exists:false,name:'PRIVATE'},{id:id(4),active:true,role:'Viewer',user_exists:true,name:'bad\nname'},{id:id(5),active:true,role:'Viewer',user_exists:true,name:'x'.repeat(201)}];
  const items=Array.from({length:6},(_,n)=>item(id(n+1)));
  await hydrateWorkspaceAssignees({query:async()=>({rows})},{organizationId:org,items,asOf});
  assert.deepEqual(items.map(x=>x.assignee.status),['INACTIVE','UNAVAILABLE','UNAVAILABLE','ACTIVE','ACTIVE','UNAVAILABLE']);assert.ok(items.every(x=>x.assignee.name===null));
  assert.ok(!JSON.stringify(items).includes('PRIVATE'));
});
test('invalid assignments and oversized retained sets fail before query',async()=>{
  const client={query:async()=>{throw Error('MUST_NOT_QUERY');}};
  for(const items of [[item(undefined)],[item('bad')],Array.from({length:111},()=>item(null))])await assert.rejects(hydrateWorkspaceAssignees(client,{organizationId:org,items,asOf}),/STATE_INVALID/);
});
test('UI accepts matching bounded DTO only and uses text nodes for member names',()=>{
  const base={...item(id(1)),assignee:{id:id(1),name:'<img src=x>',status:'ACTIVE',asOf}};
  assert.equal(assigneeLabel(base),'담당 <img src=x> · 00000000');
  for(const change of [{id:id(2)},{status:'INACTIVE'},{asOf:'bad'},{extra:'x'},{name:'x\n'},{status:'UNKNOWN'}])assert.match(assigneeLabel({...base,assignee:{...base.assignee,...change}}),/명단 미확인/);
  assert.match(assigneeLabel({...base,assignee:{...base.assignee,name:null,status:'INACTIVE'}}),/비활성/);
  assert.match(assigneeLabel({...base,assignee:{...base.assignee,name:null,status:'UNAVAILABLE'}}),/확인 불가/);
  assert.match(assigneeLabel({...base,assignee:{...base.assignee,name:null}}),/이름 미등록/);
  const doc={createElement(){return {children:[],append(x){this.children.push(x);},set innerHTML(x){throw Error('UNSAFE_SINK');}};}};
  assert.ok(createReviewCues(base,asOf,doc).children.some(x=>x.textContent.includes('<img src=x>')));
});
test('owned PG verifies organization and active membership isolation', {skip:process.env.WORKSPACE_ASSIGNEE_PG_TEST!=='1'},async()=>{
  const anchor=new pg.Pool({host:QA_TARGET.host,port:Number(QA_TARGET.port),database:QA_TARGET.database,connectionTimeoutMillis:3000});let owned,pool;
  try{
    owned=await createDisposableQaDatabase(anchor);const user=(await anchor.query('SELECT current_user AS name')).rows[0].name;
    pool=new pg.Pool({host:QA_TARGET.host,port:Number(QA_TARGET.port),database:owned.name,user});await createPostgresLiveRepository({pool}).migrate();
    await pool.query("INSERT INTO organization (id,name,slug) VALUES ($1,'Synthetic QA','qa-assignees'),($2,'Other QA','qa-other')",[org,other]);
    for(let n=1;n<=4;n++)await pool.query('INSERT INTO auth_user (id,name,email,"emailVerified") VALUES ($1,$2,$3,true)',[id(n),n===1?'QA 담당':'PRIVATE_OTHER_OR_INACTIVE',`synthetic-${n}@example.invalid`]);
    for(const [n,o,active] of [[1,org,true],[2,org,false],[3,other,true]])await pool.query("INSERT INTO workflow_member (organization_id,actor_id,role,active) VALUES ($1,$2,'Analyst',$3)",[o,id(n),active]);
    const items=[1,2,3,4].map(n=>item(id(n)));await hydrateWorkspaceAssignees(pool,{organizationId:org,items,asOf});
    assert.deepEqual(items.map(x=>x.assignee.status),['ACTIVE','INACTIVE','UNAVAILABLE','UNAVAILABLE']);assert.equal(items[0].assignee.name,'QA 담당');assert.ok(!JSON.stringify(items).includes('PRIVATE'));
    await pool.query('UPDATE workflow_member SET active=false WHERE organization_id=$1 AND actor_id=$2',[org,id(1)]);
    await hydrateWorkspaceAssignees(pool,{organizationId:org,items,asOf});assert.equal(items[0].assignee.status,'INACTIVE');assert.equal(items[0].assignee.name,null);
    // Exercise the actual repository paths; no shared fixture/schema is reset.
    await pool.query("INSERT INTO workflow_member (organization_id,actor_id,role,active) VALUES ($1,$2,'Viewer',true),($1,$3,'Analyst',true)",[org,id(4),id(5)]);
    await pool.query('INSERT INTO auth_user (id,name,email,"emailVerified") VALUES ($1,$2,$3,true)',[id(5),'QA queue only','synthetic-5@example.invalid']);
    const result=await syncPostgres({pool,operationId:'tender-service',serviceKey:'SYNTHETIC_TEST_ONLY',window:{start:'202609080000',end:'202609080100'},rows:4,dailyLimit:10,maxRequests:1,
      fetchImpl:async()=>Response.json({response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:4,totalCount:4,items:[1,2,3,4].map(n=>({bidNtceNo:`ASSIGNEE-QA-${n}`,bidNtceOrd:'000',bidNtceNm:`Synthetic QA ${n}`,rgstDt:'2026-09-08 00:00:10',bidClseDt:`2099-09-${10+n} 18:00:00`}))}}})});
    assert.equal(result.status,'SUCCEEDED');
    const tenders=(await pool.query('SELECT id FROM tender ORDER BY notice_no')).rows;
    for(let n=0;n<tenders.length;n++)await pool.query('INSERT INTO workflow_record (organization_id,tender_id,version,state,updated_at) VALUES ($1,$2,1,$3,now())',[org,tenders[n].id,{...initialWorkflow(),assigneeId:id([1,2,5,6][n]),...(n===3?{status:'EXCLUDED',reason:'Synthetic excluded row',reasonCode:'QA'}:{})}]);
    let lookups=0;const lookupBatches=[];const repo=createPostgresWorkspaceRepository({pool:{connect:async()=>{const client=await pool.connect(),original=client.query,release=client.release;client.query=function(sql,...args){if(typeof sql==='string'&&sql.includes('AS user_exists')){lookups++;lookupBatches.push(structuredClone(args[0]));}return original.call(this,sql,...args);};client.release=function(...args){client.query=original;client.release=release;return release.apply(this,args);};return client;}}});
    const principal={organizationId:org,actorId:id(4)};
    for(const read of [()=>repo.list({principal}),()=>repo.get({principal,tenderId:tenders[2].id}),()=>repo.dashboard({principal})]){
      const before=lookups,out=await read();assert.equal(lookups-before,1);const projected=out.tender?[out.tender]:out.aggregate?.todayQueue??out.items;
      assert.ok(projected.some(x=>x.assignee.name==='QA queue only'));
    }
    const search=async continuation=>{const before=lookups,out=await repo.search({principal,filters:{limit:1},...(continuation?{continuation}:{})});assert.equal(lookups-before,1);assert.equal(lookupBatches.at(-1)[0],org);assert.deepEqual(new Set(lookupBatches.at(-1)[1]),new Set([id(1),id(2),id(5)]));assert.equal(lookupBatches.at(-1)[1].length,3);return out;};
    const page=await search();assert.equal(page.items.length,1);assert.equal(page.aggregate.todayQueue.length,3);assert.ok(page.aggregate.todayQueue.some(x=>x.assignee.name==='QA queue only'));assert.ok(!page.items.some(x=>x.assignee.name==='QA queue only'));
    const continuation={fingerprint:page.fingerprint,evaluationAt:page.evaluationAt,anchor:page.nextAnchor};
    await pool.query('UPDATE auth_user SET name=$2 WHERE id=$1',[id(5),'QA renamed']);await pool.query('UPDATE workflow_member SET active=false WHERE organization_id=$1 AND actor_id=$2',[org,id(5)]);
    const next=await search(continuation);assert.equal(next.fingerprint,page.fingerprint);assert.notEqual(next.items[0].id,page.items[0].id);
    const queueOnly=next.aggregate.todayQueue.find(x=>x.internal.assigneeId===id(5));assert.equal(queueOnly.assignee.status,'INACTIVE');assert.equal(queueOnly.assignee.name,null);
    await pool.query('UPDATE workflow_member SET active=true WHERE organization_id=$1 AND actor_id=$2',[org,id(5)]);
    const renamed=await search(continuation);assert.equal(renamed.fingerprint,page.fingerprint);assert.equal(renamed.aggregate.todayQueue.find(x=>x.internal.assigneeId===id(5)).assignee.name,'QA renamed');
  }finally{try{if(pool)await pool.end();}finally{try{if(owned)await owned.drop();}finally{await anchor.end();}}}
});
