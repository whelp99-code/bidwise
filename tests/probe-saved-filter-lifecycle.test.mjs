import test from 'node:test';
import assert from 'node:assert/strict';
import {probeSavedFilterLifecycle} from '../scripts/deployment/probe-saved-filter-lifecycle.mjs';

test('ambiguous create response cleans up only its own generated filter',async()=>{
 const unrelated={id:'unrelated',version:7};let created,deleted;
 const request=async(_path,command,csrf)=>{
  if(!command)return {items:[unrelated,...(created?[created]:[])]};
  if(!csrf)throw Error('HTTP_403');
  if(command.type==='SAVE'){created={id:command.id,version:1};throw Error('SIMULATED_RESPONSE_LOSS');}
  deleted=command.id;assert.equal(command.expectedVersion,1);created=null;return {};
 };
 await assert.rejects(probeSavedFilterLifecycle(request,'synthetic-csrf'),/SIMULATED_RESPONSE_LOSS/);
 assert.ok(deleted);assert.notEqual(deleted,unrelated.id);assert.equal(created,null);
});

test('cleanup failure propagates rather than claiming a clean probe',async()=>{
 let created;
 const request=async(_path,command,csrf)=>{
  if(!command)return {items:created?[created]:[]};
  if(!csrf)throw Error('HTTP_403');
  if(command.type==='SAVE'){created={id:command.id,version:1};throw Error('SIMULATED_RESPONSE_LOSS');}
  throw Error('CLEANUP_UNAVAILABLE');
 };
 await assert.rejects(probeSavedFilterLifecycle(request,'synthetic-csrf'),/CLEANUP_UNAVAILABLE/);
});
