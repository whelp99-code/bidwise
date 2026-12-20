import {createPostgresSavedFilterRepository} from '../../src/server/db/postgres-saved-filters.mjs';
import {createPostgresUserManagementRepository} from '../../src/server/db/postgres-user-management.mjs';
import {createPostgresInvitationRepository} from '../../src/server/db/postgres-invitations.mjs';
import pg from 'pg';
import {randomUUID,randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {createAppServer} from '../../src/server.mjs';
import {createAuthKernel} from '../../src/server/auth/kernel.mjs';
import {hashPassword} from '../../src/server/auth/password.mjs';
import {createSessionHttp} from '../../src/server/session-http.mjs';
import {createWorkspaceHttp} from '../../src/server/workspace-http.mjs';
import {createPostgresWorkspaceRepository} from '../../src/server/db/postgres-workspace.mjs';
import {createPostgresWorkflowRepository} from '../../src/server/db/postgres-workflow.mjs';
import {createPostgresContractLinkRepository} from '../../src/server/db/postgres-contract-links.mjs';
import {createPostgresTenderConditionsRepository} from '../../src/server/db/postgres-tender-conditions.mjs';
import {createPostgresSubmissionScopeRepository} from '../../src/server/db/postgres-submission-scope.mjs';
import {symmetricDecrypt} from 'better-auth/crypto';
import {createOTP} from '@better-auth/utils/otp';
import {QA_TARGET,createDisposableQaDatabase} from '../../scripts/lib/qa-workspace-guard.mjs';
import {createPostgresLiveRepository} from '../../src/server/db/postgres-live.mjs';
import {createPostgresCompanyProfileRepository} from '../../src/server/db/postgres-company-profile.mjs';
import {syncPostgres} from '../../src/server/ingestion/postgres-sync.mjs';
import {initialWorkflow} from '../../src/domain/workflow.mjs';
import {createOwnedWorkspaceDatabase} from './owned-workspace-database.mjs';
export async function contractLinkFixture(t){
 if(process.env.INTERNAL_WORKSPACE_HTTP_QA!==undefined){const owned=await createOwnedWorkspaceDatabase();t.after(()=>owned.dispose());return populateContractLinkFixture(owned.pool);}
 const anchor=new pg.Pool({host:QA_TARGET.host,port:Number(QA_TARGET.port),database:QA_TARGET.database,connectionTimeoutMillis:3000});let owned,pool;
 t.after(async()=>{try{if(pool)await pool.end();}finally{try{if(owned)await owned.drop();}finally{await anchor.end();}}});
 owned=await createDisposableQaDatabase(anchor);pool=new pg.Pool({host:QA_TARGET.host,port:Number(QA_TARGET.port),database:owned.name});return populateContractLinkFixture(pool);
}
export async function populateContractLinkFixture(pool){
 const live=createPostgresLiveRepository({pool});await live.migrate();
 const org=randomUUID(),actor=randomUUID(),viewer=randomUUID(),principal={organizationId:org,actorId:actor};
 await pool.query("INSERT INTO organization(id,name,slug) VALUES($1,'Synthetic QA','contract-link-qa')",[org]);await pool.query("INSERT INTO workflow_member VALUES($1,$2,'Reviewer',true),($1,$3,'Viewer',true)",[org,actor,viewer]);
 const sync=async(operationId,raw)=>syncPostgres({pool,operationId,serviceKey:'SYNTHETIC_TEST_ONLY',window:{start:'202609080000',end:'202609080100'},rows:1,maxRequests:1,dailyLimit:20,fetchImpl:async()=>Response.json({response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:1,totalCount:1,items:[raw]}}})});
 const tenderRaw={bidNtceNo:'SYNTHETIC-T',bidNtceOrd:'000',bidNtceNm:'Synthetic tender',rgstDt:'2026-09-08 00:00:10'};
 const rawContract=n=>({untyCntrctNo:`SYNTHETIC-C${n}`,cntrctNm:`Synthetic contract ${n}`,ntceNo:'SYNTHETIC-T',rgstDt:'2026-09-08 00:00:10'});
 for(const [op,raw]of [['tender-service',tenderRaw],['contract-service',rawContract(1)],['contract-service',rawContract(2)]])if((await sync(op,raw)).status!=='SUCCEEDED')throw Error('SYNTHETIC_SETUP_FAILED');
 const tender=(await pool.query('SELECT id,current_revision_id FROM tender')).rows[0],contracts=(await pool.query('SELECT id,current_revision_id FROM contract ORDER BY natural_key')).rows;
 const winId=randomUUID(),state={...initialWorkflow(),status:'WON',version:5,submission:{submittedAt:'2026-09-08T00:00:00.000Z',confirmerId:actor,waiverReason:null},outcome:{kind:'WON',awardId:'SYNTHETIC-AWARD',reason:'Synthetic outcome'}};
 await pool.query('INSERT INTO workflow_record VALUES($1,$2,5,$3,now())',[org,tender.id,state]);
 const result={organizationId:org,tenderId:tender.id,state,auditEventId:winId},detail={fromStatus:'SUBMITTED',toStatus:'WON',authorization:{requiredRole:'Reviewer',noteAuthorId:null},evidence:{revisionId:tender.current_revision_id,award:{status:'VERIFIED',awardId:state.outcome.awardId,awardRevisionId:'synthetic-award-revision',dbLinkVerified:true}}};
 await pool.query("INSERT INTO workflow_event VALUES($1,$2,$3,$4,'CONFIRM_WIN',$5,$6,$7,$8,clock_timestamp())",[winId,org,tender.id,actor,randomUUID(),'a'.repeat(64),result,detail]);
 const evidenceId=randomUUID();await createPostgresCompanyProfileRepository({pool}).registerEvidence({principal,command:{requestId:evidenceId,sourceLabel:'Synthetic contract evidence',contentText:'Synthetic only; company contract checked for QA.',rightsConfirmed:true}});
 const target={principal,tenderId:tender.id};
 const approve=(expectedVersion=0,index=0)=>({type:'APPROVE',expectedVersion,requestId:randomUUID(),payload:{expectedWorkflowVersion:5,sourceRevision:tender.current_revision_id,winEventId:winId,contractId:contracts[index].id,contractRevision:contracts[index].current_revision_id,evidenceId,reason:'Synthetic internal confirmation',acknowledged:true}});
 return {pool,live,principal,viewer,target,tender,contracts,state,winId,evidenceId,approve,sync,tenderRaw,rawContract};
}
// Real local SESSION/MFA around synthetic source records in an owned disposable DB.
// No real account, external provider, credential logging or shared schema mutation.
export async function contractLinkHttpFixture(t,{port=0,invitations=true,internalQa=false}={}){
 const f=await contractLinkFixture(t);let inner;
 const server=createServer((req,res)=>{if(inner)inner.emit('request',req,res);else{res.statusCode=503;res.end();}});
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});
 t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));});
 const origin=`http://127.0.0.1:${server.address().port}`,secret=randomBytes(32).toString('hex'),organizationId=f.principal.organizationId;
 const kernel=createAuthKernel({pool:f.pool,secret,baseURL:origin,organizationId,allowInsecureLocalhost:true}),context=await kernel.auth.$context,password=randomUUID()+'Qa!';
 const user=await context.internalAdapter.createUser({name:'Synthetic Reviewer',email:randomUUID()+'@example.invalid',emailVerified:true});
 await context.internalAdapter.createAccount({userId:user.id,accountId:user.id,providerId:'credential',password:await hashPassword(password)});
 await f.pool.query("INSERT INTO workflow_member(organization_id,actor_id,role) VALUES($1,$2,'Reviewer')",[organizationId,user.id]);
 f.principal.actorId=user.id;
 const repository=createPostgresContractLinkRepository({pool:f.pool});
 const invitationKeyring={activeKeyId:'qa1',encryptionKeys:[{id:'qa1',key:randomBytes(32).toString('base64url')}],auditKey:randomBytes(32).toString('base64url')};
 async function reconfigure(internalQa){
 const invitationOptions={internalQa,organizationId};
 const workspace=createWorkspaceHttp({kernel,invitationRepository:invitations?createPostgresInvitationRepository({pool:f.pool,keyring:invitationKeyring,allowedDomains:['example.invalid'],...invitationOptions}):undefined,userManagementRepository:createPostgresUserManagementRepository({pool:f.pool}),savedFilterRepository:createPostgresSavedFilterRepository({pool:f.pool}),contractLinkRepository:repository,readRepository:createPostgresWorkspaceRepository({pool:f.pool}),workflowRepository:createPostgresWorkflowRepository({pool:f.pool}),profileRepository:createPostgresCompanyProfileRepository({pool:f.pool,identitySecret:secret}),conditionsRepository:createPostgresTenderConditionsRepository({pool:f.pool}),submissionScopeRepository:createPostgresSubmissionScopeRepository({pool:f.pool}),origin,csrfSecret:secret});
 const session=createSessionHttp({kernel,pool:f.pool,origin,organizationId,workspaceHttp:workspace});inner=await createAppServer({authMode:'SESSION',dataMode:'LIVE',liveRepository:f.live,sessionHttp:session});
 }
 await reconfigure(internalQa);
 const auth=(path,body,cookie)=>kernel.auth.handler(new Request(origin+'/api/auth'+path,{method:'POST',headers:{origin,'content-type':'application/json',...(cookie?{cookie}:{})},body:JSON.stringify(body)}));
 const otp=async(id=user.id)=>{const encrypted=(await f.pool.query('SELECT secret FROM auth_two_factor WHERE "userId"=$1',[id])).rows[0].secret;return createOTP(await symmetricDecrypt({key:secret,data:encrypted})).totp();};
 const role=role=>f.pool.query('UPDATE workflow_member SET role=$3 WHERE organization_id=$1 AND actor_id=$2',[organizationId,user.id,role]);
 return {...f,repository,origin,user,password,auth,otp,role,kernel,reconfigure,route:`${origin}/api/v1/tenders/${f.tender.id}/contract-link`};
}
