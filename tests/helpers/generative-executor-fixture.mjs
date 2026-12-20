import {randomUUID} from 'node:crypto';
import {generativeJobFixture} from './generative-job-fixture.mjs';
import {documentSourceFixture} from './document-source-fixture.mjs';
import {createGenerativeSourceReader} from '../../src/server/generative-source.mjs';
import {createGenerativeCountSourceReader} from '../../src/server/generative-count-source.mjs';
import {createPostgresDocumentRedactionRepository} from '../../src/server/db/postgres-document-redactions.mjs';
import {createPostgresGenerativeCountsRepository} from '../../src/server/db/postgres-generative-counts.mjs';
import {createPostgresGenerativeExecutor} from '../../src/server/db/postgres-generative-executor.mjs';
import {prepareGenerativeWire} from '../../src/server/generative-wire.mjs';
import {sha} from '../../src/server/generative-contract.mjs';
import {apiKey,model,envelope} from './generative-fixture.mjs';

export async function generativeExecutorFixture(t){
 const db=await generativeJobFixture();t.after(db.cleanup);
 const f=await documentSourceFixture(t,{state:db.state,documents:[{texts:['영상 장비 유지보수 사업입니다.','서류 목록은 첨부 문서에서 확인합니다.']}]});
 const reviewAgain=async()=>{const redactionReader=createGenerativeSourceReader({documentReviewReader:f.reviewReader,documentIds:f.documentIds,clock:f.clock}),repo=createPostgresDocumentRedactionRepository({pool:db.pool,redactionReader}),target={principal:db.principal,tenderId:f.target.tenderId,documentId:f.documentIds[0]},view=await repo.get(target);return repo.execute({...target,command:{requestId:randomUUID(),expectedVersion:view.version,scopeHash:view.scopeHash,edits:[],decision:'REVIEW_INTERNAL',reviewedAllEdits:true,acknowledgedSourceLimits:true}});};
 await reviewAgain();const reader=createGenerativeCountSourceReader({documentReviewReader:f.reviewReader,documentIds:f.documentIds,clock:f.clock}),executor=createPostgresGenerativeExecutor({pool:db.pool,sourceReader:reader});
 const client=await db.pool.connect();let snapshot;try{await client.query('BEGIN');snapshot=await reader.withStableProcessing(()=>reader.readEvidence({principal:db.principal,target:f.target,query:(sql,values)=>client.query(sql,values),role:'Admin',signal:new AbortController().signal,model,credentialFingerprint:sha(apiKey),maxOutputTokens:256}));await client.query('COMMIT');}finally{client.release();}
 const wire=prepareGenerativeWire(snapshot.input,{model,maxOutputTokens:256}),spec={...db.spec,inputHash:wire.inputHash,inputBytes:wire.inputBytes,requestBodyHash:wire.requestBodyHash,sourceScopeHash:snapshot.sourceScopeHash};
 const {policyId}=await executor.approve({principal:db.principal,spec});
 const counts=createPostgresGenerativeCountsRepository({pool:db.pool,sourceReader:reader}),info=await counts.inspectSource({principal:db.principal,tenderId:f.target.tenderId,model,credentialFingerprint:sha(apiKey),maxOutputTokens:256});
 const countPolicy=await counts.approve({principal:db.principal,spec:{...info,approvalEvidenceHash:sha('synthetic count permission'),dataControlsHash:sha('synthetic count controls'),countChargePolicyHash:sha('synthetic unknown count charge acceptance'),unknownChargeAcknowledged:true,maxCalls:3}});
 const countResult=await counts.executeCount({principal:db.principal,policyId:countPolicy.policyId,requestId:randomUUID(),apiKey,model,maxOutputTokens:256,fetchImpl:async()=>Response.json({object:'response.input_tokens',input_tokens:100})});
 const evidence={countResult,limits:{model,contextTokens:4096,maxOutputTokens:8192,evidenceHash:sha('synthetic model limits'),validUntil:spec.validUntil},rates:{model,credentialFingerprint:sha(apiKey),currency:'USD_NANO',inputUnitNano:spec.inputUnitNano,outputUnitNano:spec.outputUnitNano,evidenceHash:spec.rateEvidenceHash,validUntil:spec.validUntil}};
 let calls=0;const request=(more={})=>({principal:db.principal,policyId,requestId:randomUUID(),apiKey,model,maxOutputTokens:256,evidence,fetchImpl:async()=>{calls++;return Response.json(envelope(snapshot.input));},...more});
 return {...db,f,reader,executor,counts,countPolicy,policyId,spec,wire,snapshot,evidence,request,reviewAgain,calls:()=>calls};
}
