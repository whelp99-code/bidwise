import test from 'node:test';
import assert from 'node:assert/strict';
import {collectionQuota} from '../src/server/ingestion/collection-quota.mjs';

test('existing reported usage retains its subtraction semantics',()=>{
 assert.deepEqual(collectionQuota({limit:100,externalUsed:20}),{basis:'LOCAL_ESTIMATE',limit:100,externalUsed:20,allowance:80});
 assert.equal(collectionQuota({limit:6,externalUsed:6}).allowance,0);
});
test('explicit local cap retains UNKNOWN external use rather than converting it to zero',()=>{
 const input={basis:'LOCAL_CAP',limit:6,externalUsed:null},copy=structuredClone(input);
 assert.deepEqual(collectionQuota(input),{...input,allowance:6});assert.deepEqual(input,copy);
});
test('unknown usage requires the explicit local-cap tag and cannot mix with a usage claim',()=>{
 for(const input of [{limit:6,externalUsed:null},{basis:'LOCAL_CAP',limit:6,externalUsed:0},{basis:'LOCAL_CAP',limit:6},
  {basis:'OTHER',limit:6,externalUsed:null},{limit:0,externalUsed:0},{limit:1001,externalUsed:0},{limit:6,externalUsed:7},
  {limit:6,externalUsed:0,extra:true},{basis:'LOCAL_CAP',limit:'6',externalUsed:null},null,[]])
  assert.throws(()=>collectionQuota(input),/INVALID_COLLECTION_QUOTA/);
});
test('quota validation cannot execute getters or accept inherited entries',()=>{
 let called=false;const input={limit:6,get externalUsed(){called=true;return 0;}};
 assert.throws(()=>collectionQuota(input),/INVALID_COLLECTION_QUOTA/);assert.equal(called,false);
 assert.throws(()=>collectionQuota(Object.create({limit:6,externalUsed:0})),/INVALID_COLLECTION_QUOTA/);
});
