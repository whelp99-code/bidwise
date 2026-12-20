import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { JOINT_REGION_EXAMPLE, isJointRegionProofs } from '../public/joint-region-values.js';
import { parseCompanyFactValue, formatCompanyFactValue, companyFactHint } from '../public/company-fact-types.js';
import { validateCompanyProfile } from '../src/domain/company-profile.mjs';
const kind='JOINT_VENTURE.regionProofs';
const sample=()=>({proofs:[{tenderId:'tender:001',sourceRevision:'revision:01',partnerCode:'0007',codeSystem:'region-system-v1',regionCodes:['001','003']}]});
const profile=value=>({preferences:{keywords:[],regions:[],amountMin:null,amountMax:null,minimumLeadDays:null},facts:[{id:randomUUID(),kind,value,evidenceRef:randomUUID(),validUntil:null}]});
test('joint region proof roundtrips source/partner/code-system and leading zeros without deriving eligibility',()=>{
 const v=sample(),p=profile(v);assert.equal(isJointRegionProofs(v),true);assert.equal(isJointRegionProofs(JOINT_REGION_EXAMPLE),true);
 assert.deepEqual(parseCompanyFactValue(kind,formatCompanyFactValue(kind,v)),v);
 const copy=validateCompanyProfile(p);assert.deepEqual(copy,p);v.proofs[0].regionCodes.push('004');assert.equal(copy.facts[0].value.proofs[0].regionCodes.length,2);
 assert.match(companyFactHint(kind),/이 등록만으로/);assert.match(companyFactHint(kind),/같은 파트너/);
});
test('exact proof schema rejects ambiguous scope, duplicate rows, blank codes and type coercion',()=>{
 for(const change of [v=>v.extra=true,v=>v.proofs=[],v=>v.proofs[0].score=1,v=>v.proofs[0].tenderId='',v=>v.proofs[0].sourceRevision=null,v=>v.proofs[0].partnerCode=7,v=>v.proofs[0].codeSystem=' ',v=>v.proofs[0].regionCodes=[],v=>v.proofs[0].regionCodes=['001','001'],v=>v.proofs[0].regionCodes=[1],v=>v.proofs[0].regionCodes=[' x'],v=>v.proofs.push({...v.proofs[0],regionCodes:['different']}),v=>v.proofs[0].codeSystem='x'.repeat(201),v=>v.proofs=Array.from({length:21},(_,i)=>({...v.proofs[0],partnerCode:String(i)}))]){
  const v=sample();change(v);assert.equal(isJointRegionProofs(v),false);assert.throws(()=>parseCompanyFactValue(kind,JSON.stringify(v)));assert.throws(()=>validateCompanyProfile(profile(v)),{code:'VALIDATION_ERROR'});
 }
 const v=sample();v.proofs.push({...v.proofs[0],sourceRevision:'revision:02'});assert.equal(isJointRegionProofs(v),true);
});
test('parser rejects escaped duplicate keys; server detachment rejects accessors before invocation',()=>{
 for(const code of [0,31,127,128,133,159]){const v=sample();v.proofs[0].partnerCode=`a${String.fromCharCode(code)}b`;assert.equal(isJointRegionProofs(v),false);assert.throws(()=>validateCompanyProfile(profile(v)),{code:'VALIDATION_ERROR'});}
 assert.throws(()=>parseCompanyFactValue(kind,JSON.stringify(sample()).replace('"partnerCode":"0007"','"partnerCode":"0007","partner\\u0043ode":"0008"')),/중복 키/);
 const v=sample();Object.defineProperty(v.proofs[0],'partnerCode',{enumerable:true,get(){assert.fail('getter executed');}});assert.throws(()=>validateCompanyProfile(profile(v)),{code:'VALIDATION_ERROR'});
 const sparse=sample();sparse.proofs=new Array(1);assert.throws(()=>validateCompanyProfile(profile(sparse)),{code:'VALIDATION_ERROR'});
});
test('whole-profile byte limit remains independent of bounded row count',()=>{
 const v=sample();v.proofs=Array.from({length:20},(_,i)=>({...v.proofs[0],partnerCode:String(i),regionCodes:Array.from({length:20},(_,j)=>String(j)+'한'.repeat(190))}));
 assert.equal(isJointRegionProofs(v),true);assert.throws(()=>validateCompanyProfile(profile(v)),{code:'VALIDATION_ERROR'});
});
