import {isMainThread} from 'node:worker_threads';import {createHash} from 'node:crypto';import {isDeepStrictEqual} from 'node:util';
import path from 'node:path';import {lstat,realpath} from 'node:fs/promises';
import {readPrivateDocument} from './ingestion/document-processing.mjs';
const sources=new WeakSet(),hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v),uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v),run=v=>typeof v==='string'&&/^run-[A-Za-z0-9_-]{1,32}$/.test(v);
const sha=v=>createHash('sha256').update(v).digest('hex'),fail=code=>{throw Object.assign(new Error(code),{code});};
const freeze=v=>{if(v&&typeof v==='object'){for(const value of Object.values(v))freeze(value);Object.freeze(v);}return v;};
// This is a read-only computation capability, NOT a current authorization grant.
// Only the fixed worker creates it. The parent must validate current PG state and
// private inputs after worker termination before returning any result.
export function createWorkerInspectionSource(snapshot){
 if(isMainThread)fail('INVALID_INPUT');
 const p=snapshot?.integrity,r=snapshot?.record;
 if(!snapshot||Object.keys(snapshot).sort().join(',')!=='integrity,record'||Buffer.byteLength(JSON.stringify(snapshot))>2*1024*1024||!p||Object.keys(p).sort().join(',')!=='actorId,kind,organizationId,revisionId,sha256,sourceRecordId'||p.kind!=='POSTGRESQL'||![p.actorId,p.organizationId].every(uuid)||![p.revisionId,p.sourceRecordId,p.sha256,r?.id,r?.payloadHash].every(hash)||sha(r.id+r.payloadHash)!==p.revisionId)fail('STATE_INVALID');
 const value=freeze(structuredClone(snapshot)),check=async candidate=>{if(candidate!==value)fail('INVALID_INPUT');};
 const source=Object.freeze({read:async tenderId=>{if(tenderId!==value.record.id)fail('SOURCE_CHANGED');return value;},check,publish:async(candidate,callback)=>{await check(candidate);if(typeof callback!=='function')fail('INVALID_INPUT');return callback();}});sources.add(source);return source;
}
export const isWorkerInspectionSource=value=>sources.has(value);
async function privateDir(dir){const s=await lstat(dir);if(!s.isDirectory()||s.isSymbolicLink()||s.uid!==process.getuid()||(s.mode&0o077)||await realpath(dir)!==dir)fail('STATE_INVALID');}
export async function verifyWorkerInspection({cwd,processingRun,documentId,result,snapshot}){
 if(!path.isAbsolute(cwd)||!run(processingRun)||!hash(documentId))fail('INVALID_INPUT');
 const proof=result?.inspectionProof,p=snapshot.integrity,r=snapshot.record;
 if(!proof||Object.keys(proof).sort().join(',')!=='manifestSha256,quarantineRun'||!run(proof.quarantineRun)||!hash(proof.manifestSha256)||result.tenderId!==r.id||result.revisionId!==p.revisionId||result.payloadHash!==r.payloadHash||result.processingRun!==processingRun||!isDeepStrictEqual(result.sourceIntegrity,{...p,unchanged:true})||!hash(result.processingReceiptSha256)||result.publicationAllowed!==false||result.analysisReady!==false||result.externalAITransfer!==false||result.candidateRun!==null||!Array.isArray(result.documents)||result.documents.length!==1||result.documents[0].documentId!==documentId)fail('STATE_INVALID');
 const root=path.join(cwd,'.runtime/private-document-analysis'),dir=path.join(root,processingRun);await privateDir(root);await privateDir(dir);
 const bytes=await readPrivateDocument(path.join(dir,'receipt.json'),128*1024);if(sha(bytes)!==result.processingReceiptSha256)fail('SOURCE_CHANGED');const receipt=JSON.parse(bytes);
 if(receipt.quarantineRun!==proof.quarantineRun||!Array.isArray(receipt.results))fail('STATE_INVALID');
 const entries=receipt.results.filter(x=>x.documentId===documentId);if(entries.length!==1||![entries[0].sha256,entries[0].extractionSha256].every(hash))fail('STATE_INVALID');
 const qroot=path.join(cwd,'.runtime/private-documents'),qdir=path.join(qroot,proof.quarantineRun);await privateDir(qroot);await privateDir(qdir);
 if(sha(await readPrivateDocument(path.join(qdir,'manifest.json'),128*1024))!==proof.manifestSha256||sha(await readPrivateDocument(path.join(qdir,documentId+'.bin')))!==entries[0].sha256||sha(await readPrivateDocument(path.join(dir,documentId+'.json'),16*1024*1024))!==entries[0].extractionSha256)fail('SOURCE_CHANGED');
}
