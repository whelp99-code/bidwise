import {WorkflowError} from '../domain/workflow.mjs';
import {normalizeWorkspaceFilters,WORKSPACE_QUERY_FIELDS} from './workspace-query.mjs';
const fail=()=>{throw new WorkflowError('VALIDATION_ERROR');};
export const savedFilterUuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
export function savedFilterObject(raw,allowed,required=allowed){
 if(!raw||Object.getPrototypeOf(raw)!==Object.prototype)fail();
 const descriptors=Object.getOwnPropertyDescriptors(raw),keys=Reflect.ownKeys(descriptors);
 if(keys.some(k=>typeof k!=='string'||!allowed.includes(k)||!descriptors[k].enumerable||!Object.hasOwn(descriptors[k],'value'))||required.some(k=>!Object.hasOwn(descriptors,k)))fail();
 return Object.fromEntries(keys.map(k=>[k,descriptors[k].value]));
}
export function validateSavedFilterPrincipal(raw){const p=savedFilterObject(raw,['organizationId','actorId']);if(!savedFilterUuid(p.organizationId)||!savedFilterUuid(p.actorId))fail();return p;}
export function validateSavedFilterCommand(raw){
 const c=savedFilterObject(raw,['type','id','requestId','expectedVersion','payload']);
 if(!['SAVE','DELETE'].includes(c.type)||!savedFilterUuid(c.id)||!savedFilterUuid(c.requestId)||!Number.isInteger(c.expectedVersion)||c.expectedVersion<0||c.expectedVersion>2147483646)fail();
 if(c.type==='DELETE'){savedFilterObject(c.payload,[]);return {...c,payload:{}};}
 const p=savedFilterObject(c.payload,['name','query']);if(typeof p.name!=='string'||/[\u0000-\u001f\u007f]/.test(p.name))fail();const name=p.name.normalize('NFC').trim();if(!name||name.length>80)fail();
 const fields=WORKSPACE_QUERY_FIELDS.filter(k=>!['priorityBucket','workflowStatus','sourceFreshness'].includes(k)),input=savedFilterObject(p.query,fields,[]);
 for(const [k,v]of Object.entries(input))if(typeof v!=='string'||!v.trim()||/[\u0000-\u001f\u007f]/.test(v)||['deadlineFrom','deadlineTo'].includes(k)&&!/^\d{4}-\d\d-\d\d$/.test(v)||k==='limit'&&!['25','50','100'].includes(v))fail();
 const normalized=normalizeWorkspaceFilters(input),query={};
 for(const k of fields)if(normalized[k]!==null)query[k]=['deadlineFrom','deadlineTo','amountMin','amountMax'].includes(k)?input[k]:String(normalized[k]);
 return {...c,payload:{name,query}};
}
