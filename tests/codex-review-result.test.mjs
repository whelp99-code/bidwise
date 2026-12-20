import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {validateCodexReviewResult} from '../src/server/providers/codex-review-result.mjs';
import {generativeInput,generativeOutput} from './helpers/generative-fixture.mjs';
function fixture(){const input=generativeInput();return {requestId:randomUUID(),input,output:generativeOutput(input),observedAt:new Date().toISOString()};}
test('validated Codex envelope does not imply execution publication or zero billing',()=>{
 const result=validateCodexReviewResult(fixture());
 assert.equal(result.analyses.length,5);
 assert.equal(result.executionEvidence,'NOT_ATTACHED');
 assert.equal(result.publicationAllowed,false);assert.equal(result.analysisReady,false);
 assert.equal(result.semanticValidation,'NOT_RUN');assert.equal(result.modelVersion,null);
 assert.deepEqual(result.billing,{basis:'UNKNOWN',chargedAmount:null});
});
test('caller cannot inject execution or approval evidence',()=>{
 for(const key of ['executionEvidence','publicationAllowed','modelVersion','billing']){
  assert.throws(()=>validateCodexReviewResult({...fixture(),[key]:'forged'}),{code:'INPUT_INVALID'});
 }
});
test('malformed identity timestamp and source citations are rejected',()=>{
 for(const patch of [{requestId:'bad'},{observedAt:'yesterday'}])assert.throws(()=>validateCodexReviewResult({...fixture(),...patch}),{code:'INPUT_INVALID'});
 const args=fixture();args.output.analyses[0].items[0].citations[0].quote='fabricated';
 assert.throws(()=>validateCodexReviewResult(args),{code:'OUTPUT_INVALID'});
});
