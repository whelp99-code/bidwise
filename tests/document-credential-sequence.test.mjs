import test from 'node:test';
import assert from 'node:assert/strict';
import {documentSequenceHasCredential} from '../src/server/document-candidates.mjs';
import {validateGenerativeInput,sha} from '../src/server/generative-contract.mjs';

// Independent unbounded oracle preserving historical positives plus every
// reconstructed prefix. Later Unicode composition cannot revoke a detection.
const normal=v=>v.normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g,'').replace(/\p{Pd}/gu,'-');
const matches=n=>/(?:service.?key|api.?key|password|secret|token|인증키|비밀번호)\s*[:=：]|(?:bearer\s+|sk-)[a-z0-9_-]{12,}|[a-z0-9+/_=-]{40,}/i.test(n);
function reference(texts){
 const normalized=texts.map(normal),parts=normalized.map(t=>t.replace(/\s+/gu,' '));
 if(normalized.some(matches))return true;
 for(let end=1;end<=parts.length;end++){
  const views=[parts[end-1],parts.slice(0,end).join('').replace(/\s+/gu,' '),parts.slice(0,end).join(' ').replace(/\s+/gu,' ')];
  if(views.some(matches)||views.some(v=>matches(v.normalize('NFKC'))))return true;
 }return false;
}

test('credential carry equals the unbounded policy across seeded partitions and Unicode boundaries',()=>{
 let seed=34871;const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;};
 const fragments=['안전한 문장','service key: synthetic','api\nkey=synthetic','password\t\n: synthetic','ＳＥＣＲＥＴ：synthetic','token\u200b=synthetic','인증키\u3000: synthetic','비밀번호 = 합성','Bearer abcdefghijklmnop','sk-abcdefghijklmnop','A'.repeat(39),'A'.repeat(40),'---'.repeat(20),'\uFDFA'.repeat(200),'문서📄문장','password',':synthetic',' \u200b ', '안전한 문단 '.repeat(40)];
 for(let iteration=0;iteration<1200;iteration++){
  const text=Array.from({length:1+random()%9},()=>fragments[random()%fragments.length]).join(random()%2?'\n':'');
  const parts=[];for(let offset=0;offset<text.length;){const width=1+random()%180;parts.push(text.slice(offset,offset+width));offset+=width;}
  assert.equal(documentSequenceHasCredential(parts),reference(parts),'synthetic partition '+iteration);
 }
});

test('credential carry keeps long whitespace continuations and detects normalized boundary-only labels',()=>{
 for(const count of [0,1,120,121,300,1000]){
  const texts=['password',...Array(count).fill(' \u200b \n'),':synthetic'];
  assert.equal(documentSequenceHasCredential(texts),true);
 }
 for(const size of [0,1,127,128,129,255,256,2000,4000]){
  for(const phrase of ['service  key:synthetic','api\nkey:synthetic','Bearer\nabcdefghijklmnop','A'.repeat(40)]){
   const texts=['한'.repeat(size)+phrase.slice(0,4),phrase.slice(4)+'글'.repeat(size)];
   assert.equal(documentSequenceHasCredential(texts),reference(texts));assert.equal(documentSequenceHasCredential(texts),true);
  }
 }
 assert.equal(documentSequenceHasCredential(['안전 문서 '.repeat(2000),'다른 문서 '.repeat(2000)]),false);
});

test('normalization reconstructs credential labels across Hangul and surrogate fragments',()=>{
 const cases=[['\ud835','\udc91assword:'],[...'인증키'.normalize('NFD'),':합성'],[...'비밀번호'.normalize('NFD'),'=합성'],['\ud835\u200b\udc91assword:'],['한'.repeat(400)+'\ud835\u200b\udc91assword:']];
 for(const texts of cases)assert.equal(documentSequenceHasCredential(texts),true);
 const texts=[...'인증키'.normalize('NFD'),':합성'];
 assert.throws(()=>validateGenerativeInput({tenderId:'a'.repeat(64),revisionId:'b'.repeat(64),payloadHash:'c'.repeat(64),sources:texts.map((text,i)=>({id:sha(String(i)),text,quoteHash:sha(text)}))}),{code:'INPUT_UNSAFE'});
});

test('composition is additive and cannot revoke historical credential or prefix detections',()=>{
 for(const token of ['sk-abcdefghijkl','Bearer abcdefghijkl','A'.repeat(40)])for(const separator of ['\u200b','\u200c','\u200f','\ufeff','\u2060']){
  for(const texts of [[token+separator+'\u0301'],[token.slice(0,4),token.slice(4)+separator+'\u0301']])assert.equal(documentSequenceHasCredential(texts),true);
 }
 const prefix=['sk-abcdefghi','jkl','\u0301'];assert.equal(reference(prefix),true);assert.equal(documentSequenceHasCredential(prefix),true);
 for(const text of ['sk-abcdefghijkl\u200b\u0301','Bearer abcdefghijkl\u200b\u0301','A'.repeat(40)+'\u200b\u0301'])assert.throws(()=>validateGenerativeInput({tenderId:'a'.repeat(64),revisionId:'b'.repeat(64),payloadHash:'c'.repeat(64),sources:[{id:sha('synthetic'),text,quoteHash:sha(text)}]}),{code:'INPUT_UNSAFE'});
});
