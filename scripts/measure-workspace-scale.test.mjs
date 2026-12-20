import test from 'node:test';
import assert from 'node:assert/strict';
import { scaleOptions, scaleQueryKind, scaleExplainSample, scaleCursorSample } from './measure-workspace-scale.mjs';
const env={cwd:'/Users/exampleuser/Documents/Codex/2026-07-15/bidwise',key:undefined};
test('capacity runner requires exact workspace, explicit gate and no loaded service key',()=>{
  assert.throws(()=>scaleOptions([],env),{code:'EXPLICIT_GATE_REQUIRED'});
  assert.throws(()=>scaleOptions(['--run-disposable-e'],{...env,cwd:'/tmp'}),{code:'WRONG_WORKSPACE'});
  assert.throws(()=>scaleOptions(['--run-disposable-e'],{...env,key:'SYNTHETIC'}),{code:'KEY_MUST_NOT_BE_LOADED'});
});
test('capacity sizes are bounded, strictly increasing and cannot inject other CLI options',()=>{
  assert.deepEqual(scaleOptions(['--run-disposable-e'],env),{sizes:[121,1000,10000]});
  assert.deepEqual(scaleOptions(['--run-disposable-e','--sizes=101,1000'],env),{sizes:[101,1000]});
  for(const raw of ['0','100','10001','121,121','1000,121','121,1000,2000,3000','1e3','-1','121,',''])assert.throws(()=>scaleOptions(['--run-disposable-e',`--sizes=${raw}`],env),{code:'INVALID_INPUT'});
  assert.throws(()=>scaleOptions(['--run-disposable-e','--host=production'],env),{code:'INVALID_INPUT'});
});

test('measurement separates current and history cursor work and labels equivalent SELECT plans honestly',()=>{
  const select='SELECT t.id,t.source FROM tender t WHERE t.id=$1',args=['synthetic'];
  const declared=`DECLARE workspace_current_scan NO SCROLL CURSOR FOR ${select}`;
  for(const [sql,kind]of [[declared,'currentDeclare'],['FETCH FORWARD 50 FROM workspace_current_scan','currentFetch'],[select,'current'],['DECLARE workspace_trend_history NO SCROLL CURSOR FOR SELECT 1','historyDeclare'],['FETCH FORWARD 100 FROM workspace_trend_history','historyFetch'],['CLOSE workspace_current_scan','other']])assert.equal(scaleQueryKind(sql),kind);
  assert.deepEqual(scaleExplainSample(declared,args),{sql:select,args,basis:'EQUIVALENT_SELECT_NOT_CURSOR_PLAN'});
  assert.deepEqual(scaleExplainSample(select,args),{sql:select,args,basis:'OBSERVED_SELECT'});
  assert.equal(scaleQueryKind('WITH batch_targets AS (SELECT 1) SELECT * FROM x'),'supplementMetadata');
  assert.equal(scaleQueryKind('SELECT id,payload FROM tender_supplement_snapshot WHERE id=ANY($1::text[]) ORDER BY id'),'supplementPayload');
  assert.deepEqual(scaleCursorSample(declared,args),{sql:declared,args,basis:'OBSERVED_CURSOR'});
  const history='DECLARE workspace_trend_history NO SCROLL CURSOR FOR SELECT 1';assert.deepEqual(scaleCursorSample(history),{sql:history,args:undefined,basis:'OBSERVED_CURSOR'});
  const multiline=history.replace('FOR SELECT','FOR\n    SELECT');assert.deepEqual(scaleCursorSample(multiline),{sql:multiline,args:undefined,basis:'OBSERVED_CURSOR'});
  for(const sql of [select,'DECLARE other NO SCROLL CURSOR FOR SELECT 1','DELETE FROM tender'])assert.equal(scaleCursorSample(sql),null);
});
