import {WorkflowError} from '../domain/workflow.mjs';
import {savedFilterObject as exact,savedFilterUuid as uuid,validateSavedFilterPrincipal} from './saved-filters.mjs';
export const USER_ROLES=Object.freeze(['Viewer','Analyst','Reviewer','Admin']);
export const USER_CHANGE_REASONS=Object.freeze(['ROLE_ADJUSTMENT','ACCESS_SUSPENDED','ACCESS_RESTORED','ADMIN_HANDOVER']);
const fail=()=>{throw new WorkflowError('VALIDATION_ERROR');};
export function validateUserManagementCommand(raw){
 const c=exact(raw,['type','actorId','requestId','expectedVersion','payload']),p=exact(c.payload,['role','active','reason']);
 if(c.type!=='CHANGE'||!uuid(c.actorId)||!uuid(c.requestId)||!Number.isInteger(c.expectedVersion)||c.expectedVersion<0||c.expectedVersion>2147483646||!USER_ROLES.includes(p.role)||typeof p.active!=='boolean'||!USER_CHANGE_REASONS.includes(p.reason))fail();
 return {...c,payload:p};
}
export function validateUserManagementInput(raw,write){
 const a=exact(raw,write?['principal','command']:['principal','afterId']),principal=validateSavedFilterPrincipal(a.principal);
 if(write)return {principal,command:validateUserManagementCommand(a.command)};
 if(a.afterId!==null&&!uuid(a.afterId))fail();return {principal,afterId:a.afterId};
}
