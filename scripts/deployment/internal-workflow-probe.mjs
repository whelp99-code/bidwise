import pg from 'pg';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {symmetricDecrypt} from 'better-auth/crypto';
import {createOTP} from '@better-auth/utils/otp';
import {probeJsonRequest} from './probe-json-request.mjs';
import {probeSavedFilterLifecycle} from './probe-saved-filter-lifecycle.mjs';
const origin='http://127.0.0.1:4327',cookies=new Map();let stage='CONFIG',pool,writeAttempted=false,restored=false;
async function request(path,body,csrf){const {response:r,value}=await probeJsonRequest(origin+path,{method:body?'POST':'GET',headers:{origin,...(body?{'content-type':'application/json'}:{}),...(csrf?{'x-csrf-token':csrf}:{}),cookie:[...cookies].map(([k,v])=>`${k}=${v}`).join('; ')},...(body?{body:JSON.stringify(body)}:{})});for(const raw of r.headers.getSetCookie()){const pair=raw.split(';')[0],i=pair.indexOf('=');cookies.set(pair.slice(0,i),pair.slice(i+1));}if(r.status!==200)throw Error('HTTP_'+r.status);return value;}
try{
 if(!process.env.INTERNAL_QA_EMAIL?.endsWith('@example.invalid'))throw Error('SYNTHETIC_ONLY');
 pool=new pg.Pool({host:'/home/exampleuser/example/projects/bidwise-internal/socket',port:55439,database:'bidwise_internal',connectionTimeoutMillis:5000});
 // Synthetic QA-only authenticator fixture. Never retrieves real employee MFA.
 const identity=(await pool.query(`SELECT u.id,t.secret FROM auth_user u JOIN auth_two_factor t ON t."userId"=u.id JOIN workflow_member m ON m.actor_id=u.id WHERE u.email=$1 AND m.organization_id=$2 AND u.name='내부 합성 검증 관리자'`,[process.env.INTERNAL_QA_EMAIL,process.env.SESSION_ORGANIZATION_ID])).rows;
 assert.equal(identity.length,1);
 stage='LOGIN';await request('/api/auth/sign-in/email',{email:process.env.INTERNAL_QA_EMAIL,password:process.env.INTERNAL_QA_PASSWORD});
 stage='MFA';await request('/api/auth/two-factor/verify-totp',{code:await createOTP(await symmetricDecrypt({key:process.env.SESSION_AUTH_SECRET,data:identity[0].secret})).totp()});
 stage='SESSION';let session=await request('/api/v1/session');
 stage='USERS';const users=await request('/api/v1/users');
 assert.equal(users.organizationId,process.env.SESSION_ORGANIZATION_ID);
 assert.equal(users.actorId,identity[0].id);assert.ok(Array.isArray(users.items));
 stage='SAVED_FILTERS';const filters=await request('/api/v1/saved-filters');
 assert.equal(filters.organizationId,process.env.SESSION_ORGANIZATION_ID);
 assert.equal(filters.scope,'ORGANIZATION');assert.ok(Array.isArray(filters.items));
 stage='SAVED_FILTER_LIFECYCLE';const savedFilterLifecycle=await probeSavedFilterLifecycle(request,session.csrfToken,async()=>{
  stage='FILTER_SIGNOUT';await request('/api/auth/sign-out',{});
  await assert.rejects(request('/api/v1/saved-filters'),{message:'HTTP_401'});cookies.clear();
  stage='FILTER_RELOGIN';await request('/api/auth/sign-in/email',{email:process.env.INTERNAL_QA_EMAIL,password:process.env.INTERNAL_QA_PASSWORD});
  await request('/api/auth/two-factor/verify-totp',{code:await createOTP(await symmetricDecrypt({key:process.env.SESSION_AUTH_SECRET,data:identity[0].secret})).totp()});
  session=await request('/api/v1/session');stage='FILTER_PERSISTENCE';return session.csrfToken;
 });
 stage='LIST';const list=await request('/api/v1/tenders');assert.ok(list.items.length);
 const id=list.items[0].id,path='/api/v1/tenders/'+id;stage='DETAIL';
 const before=await request(path),state=before.tender.internal;
 const command={type:'SET_FAVORITE',payload:{favorite:!state.favorite},expectedVersion:state.version,requestId:randomUUID()};
 stage='SAVE';writeAttempted=true;const saved=await request(path+'/commands',command,session.csrfToken);assert.equal(saved.workflow.state.favorite,!state.favorite);
 stage='REPLAY';const replay=await request(path+'/commands',command,session.csrfToken);assert.deepEqual(replay.workflow.state,saved.workflow.state);
 stage='REREAD';const current=await request(path);assert.equal(current.tender.internal.favorite,!state.favorite);
 stage='RESTORE';await request(path+'/commands',{type:'SET_FAVORITE',payload:{favorite:state.favorite},expectedVersion:current.tender.internal.version,requestId:randomUUID()},session.csrfToken);
 const after=await request(path);assert.equal(after.tender.internal.favorite,state.favorite);assert.equal(after.tender.internal.version,state.version+2);restored=true;
 stage='SIGNOUT';await request('/api/auth/sign-out',{});
 stage='SIGNED_OUT_ACCESS';
 for(const route of ['/api/v1/tenders','/api/v1/users','/api/v1/saved-filters']) {
   await assert.rejects(request(route),{message:'HTTP_401'});
 }
 cookies.clear();
 console.log(JSON.stringify({status:'VERIFIED',login:'SESSION_MFA',savedFilterLifecycle,favoriteWriteReadRestore:true,identicalRequestReplay:true,userAndFilterOrganizationMatch:true,signedOutAccessDenied:true,scope:'SYNTHETIC_ORGANIZATION_ONLY',realEmployeeAcceptance:false}));
}catch(error){const category=/^HTTP_\d{3}$/.test(error?.message)?error.message:error?.code==='ERR_ASSERTION'?'ASSERTION_FAILED':'OPERATION_FAILED';console.error(JSON.stringify({code:'INTERNAL_WORKFLOW_PROBE_FAILED',stage,category,restoration:restored?'CONFIRMED':writeAttempted?'UNCONFIRMED_MANUAL_INSPECTION_REQUIRED':'NO_WRITE_ATTEMPTED'}));process.exitCode=1;}
finally{if(cookies.size)try{await request('/api/auth/sign-out',{});}catch{process.exitCode=1;console.error('SIGNOUT_UNCONFIRMED');}await pool?.end();}
