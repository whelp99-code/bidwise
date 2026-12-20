import {WorkflowError} from '../domain/workflow.mjs';
import {documentHash} from '../domain/document-decision.mjs';
import {createGenerativeSourceReader} from './generative-source.mjs';
import {createPostgresGenerativeBatchPlanRepository,validateGenerativeBatchTarget} from './db/postgres-generative-batch-plans.mjs';

export function createGenerativeBatchPlanService({pool,documentReviewReader,clock=()=>new Date()}={}){
 if(typeof pool?.connect!=='function'||typeof documentReviewReader!=='function'||typeof clock!=='function')throw TypeError('BATCH_PLAN_CONFIG_INVALID');
 return {async get(raw){const target=validateGenerativeBatchTarget(raw),reader=createGenerativeSourceReader({documentReviewReader:documentReviewReader.forPrincipal?.(target.principal)??documentReviewReader,documentIds:target.documentIds,clock}),repository=createPostgresGenerativeBatchPlanRepository({pool,redactionReader:reader});const summary=await repository.get(target),dto={...summary,summaryHash:documentHash(summary)};if(Buffer.byteLength(JSON.stringify(dto))>65536)throw new WorkflowError('STATE_INVALID');return dto;}};
}
