import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

for(const [script,args] of [['ingestion-run.mjs',['status']],['ingestion-plan.mjs',[]]]){
 test(`${script} bounds an unresponsive PostgreSQL handshake without exposing credentials`,{timeout:12000},async()=>{
  const sockets=new Set();let connections=0,child,timer;
  const server=createServer(socket=>{connections++;sockets.add(socket);socket.on('error',()=>{});socket.on('close',()=>sockets.delete(socket));});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  try{
   const secret='SYNTHETIC_PASSWORD_MUST_NOT_APPEAR',url=`postgresql://synthetic:${secret}@127.0.0.1:${server.address().port}/synthetic`;
   let stdout='',stderr='',killed=false;
   child=spawn(process.execPath,[fileURLToPath(new URL('../scripts/'+script,import.meta.url)),...args],{env:{DATABASE_URL:url},stdio:['ignore','pipe','pipe']});
   child.stdout.on('data',v=>stdout+=v);child.stderr.on('data',v=>stderr+=v);
   timer=setTimeout(()=>{killed=true;child.kill('SIGKILL');},8000);
   const result=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));});
   assert.equal(killed,false,'CLI did not terminate on unresponsive DB handshake');
   assert.deepEqual(result,{code:1,signal:null});assert.equal(connections,1);assert.equal(stdout,'');
   assert.deepEqual(JSON.parse(stderr),{error:{code:'DB_UNAVAILABLE'}});assert.ok(!stderr.includes(secret));
  }finally{clearTimeout(timer);if(child&&child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve));}
 });
}
