import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

// Caller must authenticate the synthetic QA organization before invoking.
// Only the random filter created by this invocation may be removed.
export async function probeSavedFilterLifecycle(request,csrf,reauthenticate) {
 const path='/api/v1/saved-filters',id=randomUUID();
 const create={type:'SAVE',id,requestId:randomUUID(),expectedVersion:0,
  payload:{name:'내부 합성 필터 검증',query:{keyword:'Synthetic',amountMin:'0'}}};
 let attempted=false,removed=false;
 try {
  await assert.rejects(request(path,create),{message:'HTTP_403'});
  attempted=true;
  const first=await request(path,create,csrf);
  assert.equal(first.item.id,id);assert.equal(first.item.version,1);
  const replay=await request(path,create,csrf);
  assert.equal(replay.replayed,true);assert.deepEqual(replay.item,first.item);
  const update={...create,requestId:randomUUID(),expectedVersion:1,
   payload:{name:'내부 합성 필터 수정',query:{favorite:'false'}}};
  const changed=await request(path,update,csrf);assert.equal(changed.item.version,2);
  await assert.rejects(request(path,{...update,requestId:randomUUID()},csrf),{message:'HTTP_409'});
  if(reauthenticate)csrf=await reauthenticate();
  const current=(await request(path)).items.find(item=>item.id===id);
  assert.equal(current.version,2);assert.equal(current.query.favorite,'false');
  assert.equal(current.name,update.payload.name);
  const del={type:'DELETE',id,requestId:randomUUID(),expectedVersion:2,payload:{}};
  await request(path,del,csrf);
  assert.equal((await request(path,del,csrf)).replayed,true);
  assert.equal((await request(path)).items.some(item=>item.id===id),false);removed=true;
  return {createUpdateReadDelete:true,requestReplay:true,staleVersionDenied:true,missingCsrfDenied:true,newLoginPersistence:reauthenticate?'VERIFIED':'NOT_RUN'};
 } finally {
  if(attempted&&!removed){
   const row=(await request(path)).items.find(item=>item.id===id);
   if(row)await request(path,{type:'DELETE',id,requestId:randomUUID(),expectedVersion:row.version,payload:{}},csrf);
   if((await request(path)).items.some(item=>item.id===id))throw Error('SYNTHETIC_FILTER_CLEANUP_UNCONFIRMED');
  }
 }
}
