import pg from 'pg';import {mkdtemp,readFile,rm} from 'node:fs/promises';import os from 'node:os';import path from 'node:path';import {createHash} from 'node:crypto';
import {createDisposableQaDatabase,QA_TARGET} from '../../scripts/lib/qa-workspace-guard.mjs';
import {createPostgresLiveRepository} from '../../src/server/db/postgres-live.mjs';
import {syncLive} from '../../src/server/ingestion/live-sync.mjs';
import {createPostgresDocumentDecisionRepository} from '../../src/server/db/postgres-document-decisions.mjs';
export async function documentDecisionFixture(){
 if(process.env.DOCUMENT_DECISION_PG_TEST!=='1')throw Error('EXPLICIT_QA_REQUIRED');
 const anchor=new pg.Pool({host:QA_TARGET.host,port:Number(QA_TARGET.port),database:QA_TARGET.database,connectionTimeoutMillis:3000});let owned,pool,tmp;
 const cleanup=async()=>{try{if(pool)await pool.end();}finally{try{if(owned)await owned.drop();}finally{await anchor.end();if(tmp)await rm(tmp,{recursive:true,force:true});}}};
 try{
  owned=await createDisposableQaDatabase(anchor);pool=new pg.Pool({host:QA_TARGET.host,port:Number(QA_TARGET.port),database:owned.name,connectionTimeoutMillis:3000});const live=createPostgresLiveRepository({pool});await live.migrate();
  tmp=await mkdtemp(path.join(os.tmpdir(),'decision-fixture-'));const source=path.join(tmp,'state.json'),now=new Date().toISOString(),item={bidNtceNo:'R26BK01713093',bidNtceOrd:'000',bidNtceNm:'합성 문서 심사 공고',rgstDt:'2026-09-09 09:00:00'};
  await syncLive({statePath:source,operationId:'tender-service',serviceKey:'synthetic-key',window:{start:'202609090000',end:'202609092359'},rows:1,fetchImpl:async()=>new Response(JSON.stringify({response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:1,totalCount:1,items:[item]}}})),now:()=>new Date(now)});
  const state=JSON.parse(await readFile(source)),record=Object.values(state.current.tenders)[0];await live.importState(state);
  const org='11111111-1111-4111-8111-111111111111',actor='22222222-2222-4222-8222-222222222222',other='33333333-3333-4333-8333-333333333333';
  await pool.query("INSERT INTO organization(id,slug,name) VALUES($1,'synthetic','Synthetic'),($2,'other','Other')",[org,other]);await pool.query("INSERT INTO workflow_member(organization_id,actor_id,role,active) VALUES($1,$2,'Reviewer',true),($3,$2,'Reviewer',true)",[org,actor,other]);
  const scope={tenderId:record.id,revisionId:createHash('sha256').update(record.id+record.payloadHash).digest('hex'),payloadHash:record.payloadHash,documentId:'a'.repeat(64),sourceSha256:'b'.repeat(64),extractionSha256:'c'.repeat(64),processingReceiptSha256:'d'.repeat(64),candidateSetSha256:'e'.repeat(64),policyVersion:'document-candidates-v1',candidateCount:21,excludedLines:4,limitedLines:3,validUntil:new Date(Date.now()+3600000).toISOString()};
  let reads=0,readerError=null;const reader=async()=>{reads++;if(readerError)throw readerError;return{publicationAllowed:false,analysisReady:false,externalAITransfer:false,page:{reviewScope:structuredClone(scope)}};};
  reader.withStableProcessing=async work=>work(); // Synthetic immutable publisher; native guard tested separately.
  return {pool,live,record,scope,reader,repo:createPostgresDocumentDecisionRepository({pool,documentReviewReader:reader}),target:{principal:{organizationId:org,actorId:actor},tenderId:record.id,documentId:scope.documentId},other,cleanup,reads:()=>reads,setReaderError:e=>readerError=e};
 }catch(e){await cleanup();throw e;}
}
