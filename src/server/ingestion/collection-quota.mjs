// A local cap is a ceiling on this deployment, never an estimate of the
// account's remaining portal quota. UNKNOWN external usage must remain null.
export function collectionQuota(value) {
 const fail=()=>{throw Error('INVALID_COLLECTION_QUOTA');};
 if(!value||![Object.prototype,null].includes(Object.getPrototypeOf(value)))fail();
 const ds=Object.getOwnPropertyDescriptors(value),keys=Reflect.ownKeys(ds);
 if(keys.some(k=>typeof k!=='string'||!ds[k].enumerable||!Object.hasOwn(ds[k],'value')))fail();
 const local=ds.basis?.value==='LOCAL_CAP',expected=local?['basis','limit','externalUsed']:['limit','externalUsed'];
 if(keys.length!==expected.length||!expected.every(k=>Object.hasOwn(ds,k)))fail();
 const limit=ds.limit.value,externalUsed=ds.externalUsed.value;
 if(!Number.isSafeInteger(limit)||limit<1||limit>1000)fail();
 if(local?externalUsed!==null:!Number.isSafeInteger(externalUsed)||externalUsed<0||externalUsed>limit)fail();
 return {basis:local?'LOCAL_CAP':'LOCAL_ESTIMATE',limit,externalUsed,allowance:local?limit:limit-externalUsed};
}
