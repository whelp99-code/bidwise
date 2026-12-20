import test from 'node:test';
import assert from 'node:assert/strict';
import * as reader from '../src/server/db/postgres-supplement-read.mjs';
import { buildSupplementSnapshot } from '../src/server/ingestion/supplement-normalize.mjs';
const target={tenderId:'a'.repeat(64),revisionId:'b'.repeat(64),noticeNo:'BATCH-1',noticeOrd:'001',businessType:'service'};
const collect=async(client,targets)=>{const out=[];for await(const row of reader.readTenderSupplementsBatch(client,targets))out.push(row);return out;};
function sample(){
  const built=buildSupplementSnapshot({kind:'regions',target,items:[]});
  const row={target_index:0,tender_id:target.tenderId,revision_id:target.revisionId,id:'11111111-1111-4111-8111-111111111111',sequence:'1',kind:'regions',status:'SUCCEEDED',started_at:new Date(),completed_at:new Date(),requests:1,code:null,snapshot_id:built.id,snapshot_id_row:built.id,payload_bytes:Buffer.byteLength(JSON.stringify(built.payload))};
  return {row,built};
}
test('batch validates bounds, sparse inputs and duplicate target pairs before querying',async()=>{
  assert.equal(typeof reader.readTenderSupplementsBatch,'function');let queries=0;const client={query:async()=>{queries++;return {rows:[]};}};
  for(const targets of [null,[],Array(2),[{}],[target,target],Array.from({length:51},(_,i)=>({...target,tenderId:`t-${i}`}))])await assert.rejects(collect(client,targets),{code:'STATE_INVALID'});
  assert.equal(queries,0);
  const out=await collect(client,[target,{...target,tenderId:'legacy',revisionId:'revision-0',noticeOrd:null}]);
  assert.deepEqual(out.map(x=>[x.index,x.supplements.regions.status,x.supplements.licenses.status]),[[0,'NOT_COLLECTED','NOT_COLLECTED'],[1,'NOT_COLLECTED','NOT_COLLECTED']]);assert.equal(queries,1);
});
test('batch missing or foreign payloads and invalid mapping metadata fail closed',async()=>{
  const {row,built}=sample();
  for(const mutate of [r=>({...r,target_index:2}),r=>({...r,tender_id:'foreign'}),r=>({...r,revision_id:'foreign'}),r=>({...r,kind:'foreign'}),r=>({...r,payload_bytes:-1}),r=>({...r,sequence:'0'})]){
    await assert.rejects(collect({query:async()=>({rows:[mutate(row)]})},[target]),{code:'STATE_INVALID'});
  }
  for(const payloadRows of [[],[{id:'f'.repeat(64),payload:built.payload}],[{id:built.id,payload:built.payload},{id:built.id,payload:built.payload}],[{id:built.id,payload:{...built.payload,noticeOrd:'002'}}]]){
    let calls=0;await assert.rejects(collect({query:async()=>({rows:++calls===1?[row]:payloadRows})},[target]),{code:'STATE_INVALID'});
  }
  await assert.rejects(collect({query:async()=>({rows:[row,row]})},[target]),{code:'STATE_INVALID'});
});
test('batch preserves single projection including lastAttempt and propagates SQL failure',async()=>{
  const {row,built}=sample();let calls=0;
  const client={query:async()=>({rows:++calls===1?[row]:[{id:built.id,payload:built.payload}]})};
  const batch=await collect(client,[target]);
  const single=await reader.readTenderSupplements({query:async()=>({rows:[{...row,payload:built.payload}]})},target);
  assert.deepEqual(batch,[{index:0,supplements:single}]);assert.equal(calls,2);
  const error=new Error('synthetic database failure');await assert.rejects(collect({query:async()=>{throw error;}},[target]),e=>e===error);
});
