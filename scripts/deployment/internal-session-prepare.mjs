// Explicit synthetic QA identity only. Never provisions a real employee.
import pg from 'pg';
import {open} from 'node:fs/promises';
import {randomUUID,randomBytes} from 'node:crypto';
import {createAuthKernel} from '../../src/server/auth/kernel.mjs';
import {hashPassword} from '../../src/server/auth/password.mjs';
const root='/home/exampleuser/example/projects/bidwise-internal',file=root+'/session.env';
const pool=new pg.Pool({host:root+'/socket',port:55439,database:'bidwise_internal',connectionTimeoutMillis:5000});let handle;
try{
 if(process.argv[2]!=='--synthetic-only'||process.argv.length!==3)throw Error('EXPLICIT_QA_REQUIRED');
 const identity=(await pool.query("SELECT current_database() AS name,current_setting('port') AS port")).rows[0];
 if(identity.name!=='bidwise_internal'||identity.port!=='55439')throw Error('TARGET_INVALID');
 handle=await open(file,'wx',0o600);
 const org=randomUUID(),secret=randomBytes(32).toString('hex'),password=randomBytes(32).toString('base64url'),email='internal-qa-'+randomUUID()+'@example.invalid';
 const config={AUTH_MODE:'SESSION',SESSION_AUTH_SECRET:secret,SESSION_ORGANIZATION_ID:org,SESSION_BASE_URL:'http://127.0.0.1:4327',SESSION_ALLOW_INSECURE_LOCALHOST:'true',COMPANY_IDENTITY_HMAC_KEY:randomBytes(32).toString('hex'),INTERNAL_QA_EMAIL:email,INTERNAL_QA_PASSWORD:password};
 // Persist recovery configuration before any account mutation; exclusive create prevents rerun.
 await handle.writeFile(Object.entries(config).map(([k,v])=>`${k}=${v}`).join('\n')+'\n');await handle.sync();
 await pool.query("INSERT INTO organization(id,slug,name) VALUES($1,$2,'내부 합성 검증 전용 — 실제 회사 아님')",[org,'internal-qa-'+org]);
 const kernel=createAuthKernel({pool,secret,organizationId:org,baseURL:config.SESSION_BASE_URL,allowInsecureLocalhost:true}),context=await kernel.auth.$context;
 const user=await context.internalAdapter.createUser({name:'내부 합성 검증 관리자',email,emailVerified:true});
 await context.internalAdapter.createAccount({userId:user.id,accountId:user.id,providerId:'credential',password:await hashPassword(password)});
 await pool.query("INSERT INTO workflow_member(organization_id,actor_id,role) VALUES($1,$2,'Admin')",[org,user.id]);
 console.log('SYNTHETIC_SESSION_PREPARED_NOT_REAL_EMPLOYEE');
}catch{console.error('INTERNAL_SESSION_PREPARATION_FAILED_REVIEW_BEFORE_RETRY');process.exitCode=1;}finally{await handle?.close();await pool.end();}
