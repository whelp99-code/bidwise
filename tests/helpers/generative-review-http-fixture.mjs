import {createServer} from 'node:http';
import {randomUUID,randomBytes} from 'node:crypto';
import {generativeExecutorFixture} from './generative-executor-fixture.mjs';
import {createAppServer} from '../../src/server.mjs';
import {createAuthKernel} from '../../src/server/auth/kernel.mjs';
import {hashPassword} from '../../src/server/auth/password.mjs';
import {createSessionHttp} from '../../src/server/session-http.mjs';
import {createWorkspaceHttp} from '../../src/server/workspace-http.mjs';
import {createPostgresWorkspaceRepository} from '../../src/server/db/postgres-workspace.mjs';
import {createPostgresWorkflowRepository} from '../../src/server/db/postgres-workflow.mjs';
import {createPostgresCompanyProfileRepository} from '../../src/server/db/postgres-company-profile.mjs';
import {createPostgresTenderConditionsRepository} from '../../src/server/db/postgres-tender-conditions.mjs';
import {createPostgresSubmissionScopeRepository} from '../../src/server/db/postgres-submission-scope.mjs';
import {createGenerativeReviewService} from '../../src/server/generative-review-service.mjs';
import {symmetricDecrypt} from 'better-auth/crypto';
import {createOTP} from '@better-auth/utils/otp';

// Disposable PostgreSQL and native files only. All provider calls are mocks.
// Credentials/OTP stay in caller memory, never a test report or a real account.
export async function generativeReviewHttpFixture(t){
 const x=await generativeExecutorFixture(t),saved=await x.executor.executeGeneration(x.request());
 let inner;const server=createServer((req,res)=>{if(inner)inner.emit('request',req,res);else{res.statusCode=503;res.end();}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));});
 const origin=`http://127.0.0.1:${server.address().port}`,secret=randomBytes(32).toString('hex'),organizationId=x.principal.organizationId;
 const kernel=createAuthKernel({pool:x.pool,secret,baseURL:origin,organizationId,allowInsecureLocalhost:true}),context=await kernel.auth.$context,password=randomUUID()+'Qa!',user=await context.internalAdapter.createUser({name:'Synthetic Reviewer',email:randomUUID()+'@example.invalid',emailVerified:true});
 await context.internalAdapter.createAccount({userId:user.id,accountId:user.id,providerId:'credential',password:await hashPassword(password)});await x.pool.query("INSERT INTO workflow_member(organization_id,actor_id,role) VALUES($1,$2,'Reviewer')",[organizationId,user.id]);
 const realService=createGenerativeReviewService({pool:x.pool,documentReviewReader:x.f.reviewReader,clock:x.f.clock}),hooks={afterRead:null,afterAccess:null};
 const service={...realService,get:async args=>{const r=await realService.get(args);await hooks.afterRead?.();return r;},list:async args=>{const r=await realService.list(args);await hooks.afterRead?.();return r;},checkAccess:async args=>{const r=await realService.checkAccess(args);await hooks.afterAccess?.();return r;}};
 const workspace=createWorkspaceHttp({kernel,generativeReviewService:service,readRepository:createPostgresWorkspaceRepository({pool:x.pool,documentReviewReader:x.f.reviewReader}),workflowRepository:createPostgresWorkflowRepository({pool:x.pool}),profileRepository:createPostgresCompanyProfileRepository({pool:x.pool,identitySecret:secret}),conditionsRepository:createPostgresTenderConditionsRepository({pool:x.pool}),submissionScopeRepository:createPostgresSubmissionScopeRepository({pool:x.pool}),origin,csrfSecret:secret});
 const session=createSessionHttp({kernel,pool:x.pool,origin,organizationId,workspaceHttp:workspace});inner=await createAppServer({authMode:'SESSION',dataMode:'LIVE',liveRepository:x.live,sessionHttp:session});
 const auth=(path,body,cookie)=>kernel.auth.handler(new Request(origin+'/api/auth'+path,{method:'POST',headers:{origin,'content-type':'application/json',...(cookie?{cookie}:{})},body:JSON.stringify(body)}));
 const otp=async()=>{const encrypted=(await x.pool.query('SELECT secret FROM auth_two_factor WHERE "userId"=$1',[user.id])).rows[0].secret;return createOTP(await symmetricDecrypt({key:secret,data:encrypted})).totp();};
 const role=role=>x.pool.query('UPDATE workflow_member SET role=$3 WHERE organization_id=$1 AND actor_id=$2',[organizationId,user.id,role]);
 return {...x,saved,origin,user,password,auth,otp,role,hooks,service,route:`${origin}/api/v1/tenders/${x.f.target.tenderId}/generated-jobs`};
}
