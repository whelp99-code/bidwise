import test from 'node:test';
import assert from 'node:assert/strict';
import {classifyCodexDiagnostic as classify} from '../scripts/deployment/codex-diagnostics.mjs';
import {createCodexDiagnosticCollector} from '../scripts/deployment/codex-diagnostics.mjs';
test('stream collector recognizes every split of a limit message',()=>{
 const message='usage limit reached';
 for(let i=1;i<message.length;i++){
  const collector=createCodexDiagnosticCollector();
  collector.push(message.slice(0,i));collector.push(message.slice(i));
  assert.deepEqual(collector.result(),['LIMIT']);
  collector.clear();assert.deepEqual(collector.result(),['UNCLASSIFIED']);
 }
});
test('stream collector exposes categories only after large private input',()=>{
 const collector=createCodexDiagnosticCollector();
 collector.push('PRIVATE_SENTINEL'.repeat(100000));collector.push(' HTTP 401');
 assert.deepEqual(collector.result(),['AUTH']);
 assert.doesNotMatch(JSON.stringify(collector),/PRIVATE_SENTINEL/);
});
test('classifies provider failures without returning their text',()=>{
 for(const [input,expected] of [['usage limit reached','LIMIT'],['HTTP 429','LIMIT'],['HTTP 401','AUTH'],['model is unavailable','MODEL'],['invalid config value','CONFIG'],['stream disconnected','NETWORK']])assert.deepEqual(classify(input),[expected]);
});
test('does not treat digits inside unrelated values as HTTP status',()=>{
 assert.deepEqual(classify('request 14299 duration 4015'),['UNCLASSIFIED']);
});
test('private values never survive diagnostic projection',()=>{
 const value={message:'quota reached',token:'PRIVATE_SENTINEL',email:'private@example.invalid'};
 assert.deepEqual(classify(value),['LIMIT']);
 assert.doesNotMatch(JSON.stringify(classify(value)),/PRIVATE_SENTINEL|example/);
});
test('circular and absent input are handled without throwing',()=>{
 const circular={};circular.self=circular;
 assert.deepEqual(classify(circular),['UNCLASSIFIED']);
 assert.deepEqual(classify(undefined),['UNCLASSIFIED']);
});
test('ambiguous evidence preserves multiple categories',()=>{
 assert.deepEqual(classify('authentication failed after network connection timeout'),['AUTH','NETWORK']);
});
