import test from 'node:test';
import assert from 'node:assert/strict';
import {createCodexEventStream} from '../scripts/deployment/codex-event-stream.mjs';
test('Korean survives every byte boundary',()=>{
 const bytes=Buffer.from(JSON.stringify({type:'item.completed',text:'한글 공고'})+'\n'+JSON.stringify({type:'turn.completed'})+'\n');
 for(let i=1;i<bytes.length;i++){const events=[],s=createCodexEventStream(e=>events.push(e));s.push(bytes.subarray(0,i));s.push(bytes.subarray(i));assert.equal(s.finish().valid,true);assert.equal(events[0].text,'한글 공고');}
});
test('missing completion and unterminated trailing events fail',()=>{
 for(const text of ['{"type":"item.completed"}\n','{"type":"turn.completed"}\n{"type":"error"}','{"type":"turn.completed"}\n{"type":"turn.failed"}\n']){const s=createCodexEventStream(()=>{});s.push(Buffer.from(text));assert.equal(s.finish().valid,false);}
});
test('invalid UTF8 fails closed',()=>{const s=createCodexEventStream(()=>{});s.push(Buffer.from([0xff]));assert.equal(s.finish().valid,false);});
