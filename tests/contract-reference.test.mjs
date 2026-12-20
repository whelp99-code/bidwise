import assert from 'node:assert/strict';
import test from 'node:test';
import { contractNoticeReference } from '../src/server/ingestion/contract-reference.mjs';
import { normalizeLiveItem } from '../src/server/ingestion/live-normalize.mjs';
import { fetchLivePage,createRequestBudget } from '../src/server/ingestion/live-client.mjs';
import { syncLive,readLiveState } from '../src/server/ingestion/live-sync.mjs';
import { mkdtemp,rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('official ntceNo restored exactly without suffix/order, case or numeric guessing',()=>{
  for(const ntceNo of ['20260101001','R26BK12345678','N-001','n-001']){
    assert.deepEqual(contractNoticeReference({ntceNo}),{noticeNo:ntceNo,sourceField:'ntceNo',status:'REFERENCE_ONLY'});
    const r=normalizeLiveItem({untyCntrctNo:'C-1',ntceNo},{operationId:'contract-service',fetchedAt:'2026-09-09T00:00:00.000Z'});
    assert.equal(r.noticeNo,ntceNo);assert.equal(r.noticeOrd,null);
  }
});
test('legacy fallback is explicit; invalid or competing identities remain unlinked',()=>{
  assert.equal(contractNoticeReference({bidNtceNo:'N-1'}).sourceField,'bidNtceNo');
  assert.equal(contractNoticeReference({ntceNo:'N-1',bidNtceNo:'N-1'}).sourceField,'ntceNo');
  assert.equal(contractNoticeReference({ntceNo:'N-1',bidNtceNo:'n-1'}).status,'CONFLICT');
  for(const value of [1,true,{},[],' N-1','N-1 ','N\n1','N/1','REDACTED','a'.repeat(201)])assert.equal(contractNoticeReference({ntceNo:value,bidNtceNo:'N-1'}).noticeNo,null);
  for(const value of [undefined,null,''])assert.equal(contractNoticeReference({ntceNo:value}).status,'UNKNOWN');
});
test('contract identity/hash unchanged and other business normalization unaffected',()=>{
  const raw={untyCntrctNo:'C-1',ntceNo:'N-001'};
  const c=normalizeLiveItem(raw,{operationId:'contract-service',fetchedAt:'x'});
  const absent=normalizeLiveItem({untyCntrctNo:'C-1'},{operationId:'contract-service',fetchedAt:'x'});
  assert.equal(c.id,absent.id);assert.equal(c.naturalKey,'C-1');assert.notEqual(c.payloadHash,absent.payloadHash);
  for(const operationId of ['tender-service','award-service'])assert.equal(normalizeLiveItem({...raw,bidNtceNo:'T-1'},{operationId,fetchedAt:'x'}).noticeNo,'T-1');
});
test('actual fetch-sanitize-normalize boundary never coerces malformed notice identities',async()=>{
  const fetchRow=raw=>fetchLivePage({operationId:'contract-service',serviceKey:'test-key',window:{start:'202609010000',end:'202609012359'},pageNo:1,rows:1,budget:createRequestBudget(1),fetchImpl:async()=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:1,totalCount:1,items:[{untyCntrctNo:'C-1',...raw}]}}}))});
  for(const raw of [{ntceNo:123},{ntceNo:true},{ntceNo:{}},{ntceNo:[]},{bidNtceNo:123},{bidNtceNo:false},{ntceNo:'N-1',bidNtceNo:123}])await assert.rejects(fetchRow(raw),{code:'MALFORMED_RESPONSE'});
  const page=await fetchRow({ntceNo:'001a-N',bidNtceNo:'001a-N'});
  assert.equal(normalizeLiveItem(page.items[0],{operationId:'contract-service',fetchedAt:page.fetchedAt}).noticeNo,'001a-N');
});
test('file ingestion persists corrected contract number and remains idempotent',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'contract-reference-'));
  try{
    const raw={untyCntrctNo:'C-1',ntceNo:'N-001',rgstDt:'2026-09-01 09:00:00'};
    const options={statePath:path.join(root,'state.json'),operationId:'contract-service',serviceKey:'test-private-key',window:{start:'202609010000',end:'202609012359'},rows:1,maxRequests:1,fetchImpl:async()=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:1,totalCount:1,items:[raw]}}}))};
    assert.equal((await syncLive(options)).status,'SUCCEEDED');assert.equal((await syncLive(options)).revisionsAdded,0);
    const state=await readLiveState(options.statePath);assert.equal(Object.values(state.current.contracts)[0].noticeNo,'N-001');assert.equal(state.revisions.length,1);
  }finally{await rm(root,{recursive:true,force:true});}
});
