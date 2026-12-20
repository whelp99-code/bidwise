export async function awaitRunnerEntry(entry, runner, timeoutMs=10000) {
 let timer;
 try {
  await Promise.race([
   entry,
   Promise.resolve(runner).then(()=>{throw Error('RUNNER_ENDED_BEFORE_ENTRY');}),
   new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('RUNNER_ENTRY_TIMEOUT')),timeoutMs);}),
  ]);
 } finally {clearTimeout(timer);}
}
export async function releaseHolderAndClose(holder, close, lockId=73103104) {
 try {
  if(holder){
   let error;
   try {await holder.query('SELECT pg_advisory_unlock($1)',[lockId]);}
   catch(e){error=e;throw e;}
   finally {holder.release(error);}
  }
 } finally {await close();}
}
// A timeout reports failure, not cancellation of the underlying driver call.
// Attempt every owned cleanup step; never force-drop a database or kill peers.
export async function teardownRunner({controller,unblock,runner,cleanup,timeoutMs=10000}) {
 const errors=[];
 const attempt=async work=>{
  let timer;
  try{await Promise.race([Promise.resolve().then(work),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('RUNNER_TEARDOWN_TIMEOUT')),timeoutMs);})]);}
  catch(e){errors.push(e);}
  finally{clearTimeout(timer);}
 };
 await attempt(()=>controller.abort());
 await attempt(()=>unblock?.());
 await attempt(()=>runner);
 for(const close of cleanup)await attempt(close);
 if(errors.length)throw new AggregateError(errors,'RUNNER_TEARDOWN_FAILED');
}
