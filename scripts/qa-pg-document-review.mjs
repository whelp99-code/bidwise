// Owned, synthetic QA only. No operational database writes or model calls.
import {createServer} from 'node:http';
import {randomUUID,randomBytes} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {symmetricDecrypt} from 'better-auth/crypto';
import {createOTP} from '@better-auth/utils/otp';
import pg from 'pg';
import {createOwnedWorkspaceDatabase} from '../tests/helpers/owned-workspace-database.mjs';
import {pgDocumentReviewFixture} from '../tests/helpers/pg-document-review-fixture.mjs';
import {createAppServer} from '../src/server.mjs';
import {createAuthKernel} from '../src/server/auth/kernel.mjs';
import {hashPassword} from '../src/server/auth/password.mjs';
import {createSessionHttp} from '../src/server/session-http.mjs';
import {createWorkspaceHttp} from '../src/server/workspace-http.mjs';
import {createPostgresLiveRepository} from '../src/server/db/postgres-live.mjs';
import {createPostgresWorkspaceRepository} from '../src/server/db/postgres-workspace.mjs';
import {createPostgresWorkflowRepository} from '../src/server/db/postgres-workflow.mjs';
import {createPostgresDocumentDecisionRepository} from '../src/server/db/postgres-document-decisions.mjs';
import {createDocumentRedactionService} from '../src/server/document-redaction-service.mjs';
import {createGenerativeBatchPlanService} from '../src/server/generative-batch-plan-service.mjs';
import {createGenerativeReviewService} from '../src/server/generative-review-service.mjs';
import {createPostgresSavedFilterRepository} from '../src/server/db/postgres-saved-filters.mjs';
import {createPostgresCompanyProfileRepository} from '../src/server/db/postgres-company-profile.mjs';
import {createPostgresTenderConditionsRepository} from '../src/server/db/postgres-tender-conditions.mjs';
import {createPostgresSubmissionScopeRepository} from '../src/server/db/postgres-submission-scope.mjs';
import {createPostgresContractLinkRepository} from '../src/server/db/postgres-contract-links.mjs';
import {createPostgresFinalWinnerRefreshRepository} from '../src/server/db/postgres-final-winner-refresh.mjs';
import {createPostgresUserManagementRepository} from '../src/server/db/postgres-user-management.mjs';
import {createPostgresInvitationRepository} from '../src/server/db/postgres-invitations.mjs';

export const qaCookies=response=>response.headers.getSetCookie().map(v=>v.split(';')[0]).join('; ');
export function qaSetupFailure(error,localCleanupConfirmed){
 const confirmed=localCleanupConfirmed&&error?.message!=='OWNED_WORKSPACE_CLEANUP_UNCONFIRMED'&&error?.cleanupConfirmed!==false;
 const ownedDatabase=/^bidwise_workspace_qa_[a-f0-9]{32}$/.test(error?.ownedDatabase??'')?error.ownedDatabase:null;
 return Object.assign(Error(confirmed?'QA_SETUP_FAILED':'QA_CLEANUP_UNCONFIRMED'),{cleanupConfirmed:confirmed,ownedDatabase});
}
export async function createPgDocumentReviewQa({port=0,env=process.env,signal=new AbortController().signal,onOwnedDatabase=()=>{}}={}){
 if(![0,3467].includes(port))throw Error('QA_PORT_INVALID');
 const checkpoint=()=>signal.throwIfAborted();
 class BoundedQaPool extends pg.Pool{constructor(options){super({...options,query_timeout:5000,statement_timeout:5000,idle_in_transaction_session_timeout:30000});}}
 let db,inner,closePromise;const cleanup=[],pending=new Set();
 const outer=createServer((req,res)=>{
  if(!inner){res.writeHead(503);res.end();return;}
  const task=Promise.resolve().then(()=>inner.listeners('request')[0](req,res));pending.add(task);
  void task.catch(()=>{if(!res.headersSent)res.writeHead(503);res.end();}).finally(()=>pending.delete(task));
 });
 const close=()=>closePromise??=(async()=>{
  const failures=[];
  try{outer.closeAllConnections();if(outer.listening)await new Promise((r,j)=>outer.close(e=>e?j(e):r()));await Promise.allSettled([...pending]);}catch{failures.push('HTTP');}
  for(const work of cleanup.reverse())try{await work();}catch{failures.push('FILES');}
  try{await db?.dispose();}catch{failures.push('DATABASE');}
  if(failures.length)throw Error('QA_CLEANUP_UNCONFIRMED_'+failures.join('_'));
 })();
 try{
  checkpoint();await new Promise((r,j)=>outer.once('error',j).listen(port,'127.0.0.1',r));checkpoint();
  const origin=`http://127.0.0.1:${outer.address().port}`;
  db=await createOwnedWorkspaceDatabase({env,Pool:BoundedQaPool});onOwnedDatabase(db.target.database);checkpoint();const pool=db.pool;
  const f=await pgDocumentReviewFixture({after:fn=>cleanup.push(fn)},{pool});checkpoint();
  const organizationId=f.principal.organizationId,secret=randomBytes(32).toString('hex'),email=randomUUID()+'@example.invalid',password=randomBytes(24).toString('base64url');
  const kernel=createAuthKernel({pool,secret,baseURL:origin,organizationId,allowInsecureLocalhost:true}),context=await kernel.auth.$context;
  checkpoint();const user=await context.internalAdapter.createUser({name:'Synthetic PG Reviewer',email,emailVerified:true});checkpoint();
  await context.internalAdapter.createAccount({userId:user.id,accountId:user.id,providerId:'credential',password:await hashPassword(password)});checkpoint();
  await pool.query("INSERT INTO workflow_member(organization_id,actor_id,role,active) VALUES($1,$2,'Reviewer',true)",[organizationId,user.id]);checkpoint();
  const principal={organizationId,actorId:user.id},documentReviewReader=f.reviewReader;
  const readRepository=createPostgresWorkspaceRepository({pool,documentReviewReader}),documentDecisionRepository=createPostgresDocumentDecisionRepository({pool,documentReviewReader});
  const documentRedactionService=createDocumentRedactionService({pool,documentReviewReader,clock:f.clock}),generativeBatchPlanService=createGenerativeBatchPlanService({pool,documentReviewReader,clock:f.clock}),generativeReviewService=createGenerativeReviewService({pool,documentReviewReader,clock:f.clock});
  const keyring={activeKeyId:'qa1',encryptionKeys:[{id:'qa1',key:randomBytes(32).toString('base64url')}],auditKey:randomBytes(32).toString('base64url')};
  const workspaceHttp=createWorkspaceHttp({kernel,readRepository,documentDecisionRepository,documentRedactionService,generativeBatchPlanService,generativeReviewService,userManagementRepository:createPostgresUserManagementRepository({pool}),invitationRepository:createPostgresInvitationRepository({pool,keyring,allowedDomains:['example.invalid']}),workflowRepository:createPostgresWorkflowRepository({pool}),savedFilterRepository:createPostgresSavedFilterRepository({pool}),profileRepository:createPostgresCompanyProfileRepository({pool,identitySecret:secret}),conditionsRepository:createPostgresTenderConditionsRepository({pool}),submissionScopeRepository:createPostgresSubmissionScopeRepository({pool}),contractLinkRepository:createPostgresContractLinkRepository({pool}),finalWinnerRefreshRepository:createPostgresFinalWinnerRefreshRepository({pool,identitySecret:secret,enabled:false}),origin,csrfSecret:secret});
  const sessionHttp=createSessionHttp({kernel,pool,origin,organizationId,workspaceHttp});
  inner=await createAppServer({authMode:'SESSION',dataMode:'LIVE',liveRepository:createPostgresLiveRepository({pool}),sessionHttp});
  if(inner.listeners('request').length!==1)throw Error('QA_HANDLER_INVALID');
  const auth=(route,body={},cookie)=>fetch(origin+'/api/auth'+route,{method:'POST',signal:AbortSignal.any([signal,AbortSignal.timeout(5000)]),headers:{origin,'content-type':'application/json',...(cookie?{cookie}:{})},body:JSON.stringify(body)});
  const otp=async()=>{checkpoint();const encrypted=(await pool.query('SELECT secret FROM auth_two_factor WHERE "userId"=$1',[user.id])).rows[0]?.secret;checkpoint();if(!encrypted)throw Error('QA_MFA_NOT_ENROLLED');return createOTP(await symmetricDecrypt({key:secret,data:encrypted})).totp();};
  const setRole=async role=>{checkpoint();if(!['Viewer','Reviewer'].includes(role))throw Error('QA_ROLE_INVALID');await pool.query('UPDATE workflow_member SET role=$3 WHERE organization_id=$1 AND actor_id=$2',[organizationId,user.id,role]);checkpoint();};
  const runtime=await fetch(origin+'/api/runtime',{signal:AbortSignal.any([signal,AbortSignal.timeout(5000)])}),session=await fetch(origin+'/api/session',{signal:AbortSignal.any([signal,AbortSignal.timeout(5000)])});
  if(!runtime.ok||(await runtime.json()).workspaceReady!==true||!session.ok||(await session.json()).state!=='SIGN_IN')throw Error('QA_READINESS_FAILED');
  return {...f,pool,principal,origin,email,password,auth,otp,setRole,readRepository,documentDecisionRepository,documentRedactionService,generativeBatchPlanService,generativeReviewService,close};
 }catch(error){let localCleanupConfirmed=false;try{await close();localCleanupConfirmed=true;}catch{}throw qaSetupFailure(error,localCleanupConfirmed);}
}

async function main(){
 let qa,lines,timer,shutdownTimer,ownedDatabase=null,setupCleanupConfirmed=false,queue=Promise.resolve(),stopped=false;const stop=Promise.withResolvers(),controller=new AbortController();
 const requestStop=()=>{if(stopped)return;stopped=true;controller.abort(Error('QA_STOP_REQUESTED'));stop.resolve();shutdownTimer=setTimeout(()=>{console.error(JSON.stringify({status:'QA_CLEANUP_UNCONFIRMED',ownedDatabase}));process.exit(1);},40000);};process.on('SIGTERM',requestStop);process.on('SIGINT',requestStop);
 try{
  timer=setTimeout(requestStop,600000);qa=await createPgDocumentReviewQa({port:3467,signal:controller.signal,onOwnedDatabase:name=>ownedDatabase=name});
  if(stopped)return;
  const login=await qa.auth('/sign-in/email',{email:qa.email,password:qa.password});if(login.status!==200)throw Error('QA_LOGIN_FAILED');const pre=qaCookies(login);
  if((await qa.auth('/two-factor/enable',{password:qa.password},pre)).status!==200)throw Error('QA_ENROLL_FAILED');
  const verified=await qa.auth('/two-factor/verify-totp',{code:await qa.otp()},pre);if(verified.status!==200)throw Error('QA_MFA_FAILED');
  if((await qa.auth('/sign-out',{},qaCookies(verified))).status!==200)throw Error('QA_LOGOUT_FAILED');
  const credential=path.join(qa.cwd,'qa-credential.json');
  const writeCredential=()=>writeFile(credential,JSON.stringify({email:qa.email,password:qa.password,code:null,tenderId:qa.target.tenderId}),{mode:0o600,flag:'wx'});
  await writeCredential();console.log(`QA_READY ${qa.origin} ${credential}`);
  lines=createInterface({input:process.stdin,crlfDelay:Infinity});
  lines.on('line',command=>{if(!command)return;if(!['otp','viewer','reviewer'].includes(command)){requestStop();return;}
   queue=queue.then(async()=>{if(stopped)return;if(command==='otp'){await writeFile(credential,JSON.stringify({email:qa.email,password:qa.password,code:await qa.otp(),tenderId:qa.target.tenderId}),{mode:0o600});console.log('QA_OTP_READY');}else{await qa.setRole(command==='viewer'?'Viewer':'Reviewer');console.log('QA_ROLE_CHANGED');}}).catch(()=>{process.exitCode=1;requestStop();});
  }).once('close',requestStop);await stop.promise;
 }catch(error){setupCleanupConfirmed=error.cleanupConfirmed===true;ownedDatabase??=error.ownedDatabase??null;process.exitCode=1;console.error('QA_FAILED');}
 finally{requestStop();clearTimeout(timer);lines?.close();process.stdin.pause();await queue;try{if(qa)await qa.close();else if(!setupCleanupConfirmed)throw Error('QA_CLEANUP_UNCONFIRMED');console.log('QA_STOPPED_CLEAN');}catch{process.exitCode=1;console.error(JSON.stringify({status:'QA_CLEANUP_UNCONFIRMED',ownedDatabase}));}clearTimeout(shutdownTimer);process.removeListener('SIGTERM',requestStop);process.removeListener('SIGINT',requestStop);}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href)await main();
