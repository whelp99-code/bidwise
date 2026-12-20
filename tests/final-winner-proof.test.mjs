import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {validateOutcomeProof,FINAL_WINNER_MAX_AGE_MS} from '../src/server/db/postgres-final-winner-read.mjs';
test('outcome audit accepts historical proof but enforces closed shape and original freshness boundary',()=>{
 const p={version:1,runId:randomUUID(),payloadHash:'ab'.repeat(32),scopeVersion:1,identityVersion:1,submissionEventId:randomUUID(),openingRunId:randomUUID(),observedAt:'2026-09-09T00:00:00.000Z',checkedAt:'2026-09-09T00:14:59.999Z',maxAgeMs:FINAL_WINNER_MAX_AGE_MS,outcome:'WON'};
 assert.deepEqual(validateOutcomeProof(p),p);
 for(const patch of [{checkedAt:'2026-09-09T00:15:00.000Z'},{checkedAt:'2026-09-08T23:59:59.999Z'},{maxAgeMs:999999},{fingerprint:'ab'.repeat(32)},{outcome:'VERIFIED'},{scopeVersion:0},{payloadHash:'bad'}])assert.throws(()=>validateOutcomeProof({...p,...patch}),{code:'STATE_INVALID'});
});
