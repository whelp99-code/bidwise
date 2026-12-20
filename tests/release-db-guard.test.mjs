import test from 'node:test';
import assert from 'node:assert/strict';
import {assertBulkTestEnvironment,runLocalCommand} from '../scripts/verify-release.mjs';

test('bulk release tests reject DB targets and opt-in flags without exposing values',()=>{
  for(const key of ['DATABASE_URL','TEST_DATABASE_URL','PGHOST','PGSERVICE','PGTEST_DATABASE','PGWORKFLOW_TEST_DATABASE','RECOVERY_PG_TEST']) {
    assert.throws(()=>assertBulkTestEnvironment({[key]:'sensitive-target'}),error=>
      error.message==='BULK_TEST_DATABASE_ENV_FORBIDDEN'&&!error.message.includes('sensitive-target'));
  }
  assert.doesNotThrow(()=>assertBulkTestEnvironment({PATH:'/bin',LANG:'ko_KR.UTF-8',PGHOST:''}));
});

test('real bulk command boundary rejects before spawning any command',()=>{
  const previous=process.env.PGTEST_DATABASE;
  try {
    process.env.PGTEST_DATABASE='synthetic-guard-target';
    assert.throws(()=>runLocalCommand('/nonexistent-must-not-spawn',['--test'],process.cwd()),
      /BULK_TEST_DATABASE_ENV_FORBIDDEN/);
  } finally {
    if(previous===undefined)delete process.env.PGTEST_DATABASE;
    else process.env.PGTEST_DATABASE=previous;
  }
});
