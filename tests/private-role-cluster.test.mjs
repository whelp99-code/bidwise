import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {assertPrivateRoleEnvironment,assertPrivateRoleParent,createPrivateRoleCluster,recordPrivateRoleEvidence} from './helpers/private-role-cluster.mjs';

test('parent permits traversal-only ACL mask but rejects disclosure, mutation and wrong identity',()=>{
 const root='/home/exampleuser/example/projects/bidwise-internal';
 const stat=mode=>({isDirectory:()=>true,isSymbolicLink:()=>false,uid:1000,mode});
 for(const mode of [0o700,0o710,0o701,0o711])assert.doesNotThrow(()=>assertPrivateRoleParent(stat(mode),1000,root));
 for(const mode of [0o740,0o720,0o704,0o702,0o755,0o777])assert.throws(()=>assertPrivateRoleParent(stat(mode),1000,root),{code:'PRIVATE_ROLE_ROOT_UNSAFE'});
 for(const [s,uid,p] of [[stat(0o700),997,root],[stat(0o700),1000,root+'/other'],[{...stat(0o700),isSymbolicLink:()=>true},1000,root],[{...stat(0o700),isDirectory:()=>false},1000,root]])assert.throws(()=>assertPrivateRoleParent(s,uid,p),{code:'PRIVATE_ROLE_ROOT_UNSAFE'});
});

test('private cluster requires opt-in and rejects inherited target/credential configuration',()=>{
  for(const env of [{},{PRIVATE_ROLE_CLUSTER_QA:'true'}])assert.throws(()=>assertPrivateRoleEnvironment(env),{code:'PRIVATE_ROLE_OPT_IN_REQUIRED'});
  for(const key of ['PGHOST','PGTEST_HOST','DATABASE_URL','APP_DATABASE_URL','DATA_GO_KR_SERVICE_KEY','OPENAI_API_KEY','CODEX_API_KEY','CODEX_ACCESS_TOKEN'])assert.throws(()=>assertPrivateRoleEnvironment({PRIVATE_ROLE_CLUSTER_QA:'1',[key]:'SYNTHETIC'}),{code:'PRIVATE_ROLE_AMBIENT_CONFIG_REJECTED'});
  assert.doesNotThrow(()=>assertPrivateRoleEnvironment({PRIVATE_ROLE_CLUSTER_QA:'1',PATH:'/usr/bin',DATABASE_URL:''}));
});

test('unsupported host fails before instance creation',{skip:process.platform==='linux'},async()=>{
  await assert.rejects(createPrivateRoleCluster({env:{PRIVATE_ROLE_CLUSTER_QA:'1'}}),{code:'PRIVATE_ROLE_HOST_UNSUPPORTED'});
});

test('evidence write failure preserves only a fixed code and the owned path',async t=>{
  const base='/home/exampleuser/example/projects/bidwise-internal/.role-qa-synthetic';
  t.mock.method(fs,'writeFile',async()=>{throw Object.assign(Error('PRIVATE_DRIVER_DETAIL'),{code:'ENOSPC'});});
  await assert.rejects(recordPrivateRoleEvidence(base,'stopped.json',{status:'STOPPED'}),e=>e.code==='PRIVATE_ROLE_EVIDENCE_WRITE_FAILED'&&e.retainedDirectory===base&&!e.stack.includes('PRIVATE_DRIVER_DETAIL'));
  await assert.rejects(recordPrivateRoleEvidence('/outside','stopped.json',{}),{code:'PRIVATE_ROLE_EVIDENCE_INVALID'});
});
