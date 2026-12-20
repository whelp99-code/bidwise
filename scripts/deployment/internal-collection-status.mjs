import pg from 'pg';
import assert from 'node:assert/strict';
import {symmetricDecrypt} from 'better-auth/crypto';
import {createOTP} from '@better-auth/utils/otp';
import {probeJsonRequest} from './probe-json-request.mjs';
// Existing synthetic admin only. No workflow changes, API-key reads or portal calls.
const origin='http://127.0.0.1:4327',cookies=new Map();let pool,stage='CONFIG',summary;
async function request(path,body){
 const {response:r,value}=await probeJsonRequest(origin+path,{method:body?'POST':'GET',headers:{origin,...(body?{'content-type':'application/json'}:{}),cookie:[...cookies].map(([k,v])=>`${k}=${v}`).join('; ')},...(body?{body:JSON.stringify(body)}:{})});
 for(const raw of r.headers.getSetCookie()){const pair=raw.split(';')[0],i=pair.indexOf('=');cookies.set(pair.slice(0,i),pair.slice(i+1));}
 if(r.status!==200)throw Error('HTTP_'+r.status);return value;
}
try{
 if(process.env.INTERNAL_COLLECTION_QA!=='1'||!process.env.INTERNAL_QA_EMAIL?.endsWith('@example.invalid')||!process.env.INTERNAL_QA_PASSWORD)throw Error('SYNTHETIC_ONLY');
 const expectedCap=process.env.INTERNAL_COLLECTION_EXPECTED_CAP??'6';
 if(!/^[1-9]\d{0,3}$/.test(expectedCap)||Number(expectedCap)>1000)throw Error('EXPECTED_CAP_INVALID');
 const cap=Number(expectedCap);
 pool=new pg.Pool({host:'/home/exampleuser/example/projects/bidwise-internal/socket',port:55439,database:'bidwise_internal',connectionTimeoutMillis:5000});
 const identity=(await pool.query(`SELECT u.id,t.secret FROM auth_user u JOIN auth_two_factor t ON t."userId"=u.id JOIN workflow_member m ON m.actor_id=u.id WHERE u.email=$1 AND m.organization_id=$2 AND u.name='내부 합성 검증 관리자'`,[process.env.INTERNAL_QA_EMAIL,process.env.SESSION_ORGANIZATION_ID])).rows;
 assert.equal(identity.length,1);
 stage='LOGIN';await request('/api/auth/sign-in/email',{email:process.env.INTERNAL_QA_EMAIL,password:process.env.INTERNAL_QA_PASSWORD});
 stage='MFA';await request('/api/auth/two-factor/verify-totp',{code:await createOTP(await symmetricDecrypt({key:process.env.SESSION_AUTH_SECRET,data:identity[0].secret})).totp()});
 stage='DASHBOARD';const dashboard=await request('/api/v1/dashboard');
 stage='LIST';const list=await request('/api/v1/tenders');assert.ok(Array.isArray(list.items));
 const health=dashboard.sourceHealth;assert.equal(health.quality,'UNKNOWN');assert.equal(health.linkage,'UNKNOWN');assert.equal(health.services.length,3);
 for(const s of health.services){assert.equal(s.quota.basis,'LOCAL_CAP');assert.equal(s.quota.reportedExternalUsed,null);assert.equal(s.quota.portalRemaining,'UNKNOWN');assert.equal(s.quota.configuredLimit,cap);assert.ok(Number.isInteger(s.quota.trackedLocalUsed)&&s.quota.trackedLocalUsed>=0&&s.quota.trackedLocalUsed<=cap);assert.ok(Number.isInteger(s.quota.estimatedRemaining)&&s.quota.estimatedRemaining>=0&&s.quota.estimatedRemaining<=cap);}
 summary={status:'VERIFIED',authenticatedDashboard:true,authenticatedList:true,storedTenderTotal:list.total,quality:health.quality,linkage:health.linkage,services:health.services.map(s=>({service:s.service,status:s.status,quota:s.quota,operations:s.operations.map(o=>({operationId:o.operationId,control:o.control,lastAttempt:o.lastAttempt,checkpoint:o.checkpoint}))}))};
}catch{console.error(JSON.stringify({status:'FAILED',stage}));process.exitCode=1;}
finally{
 let signedOut=false;
 if(cookies.size)try{await request('/api/auth/sign-out',{});signedOut=true;}catch{console.error(JSON.stringify({status:'FAILED',stage:'SIGNOUT_UNCONFIRMED'}));process.exitCode=1;}
 cookies.clear();await pool?.end();
 if(summary&&signedOut)console.log(JSON.stringify({...summary,signedOut:true}));
}
