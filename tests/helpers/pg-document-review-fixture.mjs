import {EventEmitter} from 'node:events';import {readFile,writeFile,rm} from 'node:fs/promises';import path from 'node:path';
import {documentSourceFixture} from './document-source-fixture.mjs';
import {createPostgresDocumentSource} from '../../src/server/db/postgres-document-source.mjs';
import {createDocumentReviewReader} from '../../src/server/document-review.mjs';
import {createPostgresLiveRepository} from '../../src/server/db/postgres-live.mjs';
const defaultPrincipal={organizationId:'11111111-1111-4111-8111-111111111111',actorId:'22222222-2222-4222-8222-222222222222'};
// The temporary JSON is fixture setup only. It is removed before any PG worker
// or SESSION read. Scanner/parser receipts remain explicitly synthetic here.
export async function pgDocumentReviewFixture(t,{pool:provided,principal=defaultPrincipal,documents}={}){
 const f=await documentSourceFixture(t,documents?{documents}:undefined),record=Object.values(f.state.current.tenders)[0],revision=f.state.revisions.find(r=>r.id===f.target.revisionId),source=f.state.sourceRecords.find(s=>s.id===revision.sourceRecordId),date=v=>v?new Date(v):null;
 const row={id:record.id,source:record.source,business_type:record.businessType,natural_key:record.naturalKey,notice_no:record.noticeNo,title:record.title,amount:record.amount,deadline:date(record.deadline),source_as_of:date(record.sourceAsOf),collected_at:date(record.collectedAt),record,revision_id:revision.id,entity_id:record.id,source_record_id:source.id,payload_hash:record.payloadHash,notice_ord:record.noticeOrd,revision_time:date(record.revisionTime),disposition:'CURRENT',revision_record:record,operation_id:record.operationId,raw:record.raw,redaction:'ALLOWLIST_V1'};
 const state={row,role:'Reviewer',members:0,leased:0,queries:[],onMember:null,onQuery:null,failCommit:false};
 class Client extends EventEmitter{
  constructor(){super();state.leased++;this.final=false;}
  async query(input){const q=input.text??input;state.queries.push(q);if(q.includes('pg_advisory_xact_lock_shared'))this.final=true;await state.onQuery?.(q,this);
   if(q.includes('document-source:member')){await state.onMember?.(++state.members,this);return {rows:state.role===null?[]:[{role:state.role}]};}
   if(q.includes('document-source:sizes'))return {rows:[{t_bytes:1000,r_bytes:1000,s_bytes:1000}]};if(q.includes('document-source:history'))return {rows:[{current_count:1,conflict:false}]};if(q.includes('document-source:row'))return {rows:[state.row]};
   return {rows:[{id:record.id}],command:q==='COMMIT'&&this.final&&state.failCommit?'ROLLBACK':q.split(' ')[0]};
  }
  release(){state.leased--;}
 }
 const pool=provided??{connect:async()=>new Client()};
 if(provided){const live=createPostgresLiveRepository({pool});await live.migrate();await live.importState(f.state);await pool.query("INSERT INTO organization(id,slug,name) VALUES($1,'pg-review-qa','SYNTHETIC')",[principal.organizationId]);await pool.query("INSERT INTO workflow_member(organization_id,actor_id,role,active) VALUES($1,$2,'Reviewer',true)",[principal.organizationId,principal.actorId]);}
 const documentSource=createPostgresDocumentSource({pool,principal}),snapshot=await documentSource.read(record.id);
 f.receipt.sourceIntegrity={...snapshot.integrity,unchanged:true};await writeFile(path.join(f.pdir,'receipt.json'),JSON.stringify(f.receipt));await rm(f.source);state.members=0;
 const reviewReader=createDocumentReviewReader({cwd:f.cwd,clock:f.clock,pool}),bound=reviewReader.forPrincipal(principal);
 return {...f,pool,principal,record,documentSource,reviewReader,bound,pgState:state,inspection:{cwd:f.cwd,processingRun:f.receipt.processingRun,documentId:f.documentIds[0],tenderId:record.id,now:f.clock(),documentSource},receiptBytes:await readFile(path.join(f.pdir,'receipt.json'))};
}
