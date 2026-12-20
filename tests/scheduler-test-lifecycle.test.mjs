import test from 'node:test';
import assert from 'node:assert/strict';
import {awaitRunnerEntry,releaseHolderAndClose,teardownRunner} from './helpers/scheduler-test-lifecycle.mjs';
const pending=()=>new Promise(()=>{});
test('award and contract lock cleanup uses exact lock and releases failed holders',async()=>{
 for(const lockId of [73103107,73103110]){
  const error=Error('synthetic unlock failure');let released=0,closed=0;
  await assert.rejects(releaseHolderAndClose({query:async(sql,values)=>{assert.equal(sql,'SELECT pg_advisory_unlock($1)');assert.deepEqual(values,[lockId]);throw error;},release:e=>{assert.equal(e,error);released++;}},async()=>{closed++;},lockId),e=>e===error);
  assert.equal(released,1);assert.equal(closed,1);
 }
});
test('entry timeout followed by teardown cannot wait forever on an independent runner',async()=>{
 const runner=pending(),controller=new AbortController(),events=[];
 await assert.rejects(awaitRunnerEntry(pending(),runner,5),/RUNNER_ENTRY_TIMEOUT/);
 await assert.rejects(teardownRunner({controller,runner,unblock:()=>events.push('unblock'),cleanup:[()=>{events.push('pool');return pending();},()=>events.push('database')],timeoutMs:5}),e=>e instanceof AggregateError&&e.errors.length===2&&e.errors.every(x=>x.message==='RUNNER_TEARDOWN_TIMEOUT'));
 assert(controller.signal.aborted);assert.deepEqual(events,['unblock','pool','database']);
});
test('teardown cancels cooperative runner and preserves cleanup failures',async()=>{
 const controller=new AbortController();const runner=new Promise(resolve=>controller.signal.addEventListener('abort',resolve,{once:true}));
 let final=false;await assert.rejects(teardownRunner({controller,runner,cleanup:[()=>{throw Error('cleanup failed');},()=>{final=true;}],timeoutMs:50}),e=>e.errors[0].message==='cleanup failed');assert(final);
});
test('entry wait rejects early success, early error and timeout, and accepts entry',async()=>{
 await assert.rejects(awaitRunnerEntry(pending(),Promise.resolve()),/RUNNER_ENDED_BEFORE_ENTRY/);
 const error=Error('synthetic runner failure');await assert.rejects(awaitRunnerEntry(pending(),Promise.reject(error)),e=>e===error);
 await assert.rejects(awaitRunnerEntry(pending(),pending(),5),/RUNNER_ENTRY_TIMEOUT/);
 await awaitRunnerEntry(Promise.resolve(),pending());
});
test('unlock failure still discards holder and closes fixture',async()=>{
 const events=[],error=Error('synthetic unlock');
 await assert.rejects(releaseHolderAndClose({query:async()=>{throw error;},release:e=>{assert.equal(e,error);events.push('release');}},async()=>events.push('close')),e=>e===error);
 assert.deepEqual(events,['release','close']);
});
test('release failure and absent holder still reach fixture cleanup',async()=>{
 let closed=0;
 await assert.rejects(releaseHolderAndClose({query:async()=>{},release:()=>{throw Error('release failed');}},async()=>{closed++;}),/release failed/);
 await releaseHolderAndClose(null,async()=>{closed++;});assert.equal(closed,2);
});
