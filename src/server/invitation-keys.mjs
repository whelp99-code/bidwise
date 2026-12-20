import {savedFilterObject as exact} from './saved-filters.mjs';
const fail=()=>{throw TypeError('INVITATION_CONFIG_INVALID');};
export const invitationDomain=d=>typeof d==='string'&&d.length<=253&&d===d.toLowerCase()&&d.split('.').length>=2&&d.split('.').every(s=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s));
export function invitationDomains(input){if(!Array.isArray(input)||!input.length||input.length>20||input.some(d=>!invitationDomain(d))||new Set(input).size!==input.length)fail();return Object.freeze([...input]);}
export function readInvitationDomains(value){if(value===undefined||value==='')return null;if(typeof value!=='string')fail();return invitationDomains(value.split(',').map(s=>s.trim().toLowerCase()));}
const keyId=id=>typeof id==='string'&&/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id);
function key(value){if(typeof value!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(value))fail();const b=Buffer.from(value,'base64url');if(b.length!==32||b.toString('base64url')!==value||new Set(b).size<2)fail();return value;}
export function validateInvitationKeyring(raw){try{
 const r=exact(raw,['activeKeyId','encryptionKeys','auditKey']),list=r.encryptionKeys;if(!keyId(r.activeKeyId)||!Array.isArray(list)||Object.getPrototypeOf(list)!==Array.prototype||list.length<1||list.length>16)fail();
 const ds=Object.getOwnPropertyDescriptors(list);if(Reflect.ownKeys(ds).length!==list.length+1)fail();const entries=[];
 for(let i=0;i<list.length;i++){const d=ds[i];if(!d||!d.enumerable||!Object.hasOwn(d,'value'))fail();const item=exact(d.value,['id','key']);if(!keyId(item.id))fail();entries.push(Object.freeze({id:item.id,key:key(item.key)}));}
 const auditKey=key(r.auditKey);if(new Set(entries.map(e=>e.id)).size!==entries.length||new Set(entries.map(e=>e.key)).size!==entries.length||entries.some(e=>e.key===auditKey)||!entries.some(e=>e.id===r.activeKeyId))fail();return Object.freeze({activeKeyId:r.activeKeyId,encryptionKeys:Object.freeze(entries),auditKey});
 }catch{fail();}}
export function readInvitationConfig(raw={}){try{const {domains,keyring}=exact(raw,['domains','keyring'],[]),absent=v=>v===undefined||v==='';if(absent(domains)&&absent(keyring))return null;if(absent(domains)||absent(keyring)||typeof keyring!=='string'||keyring.length>16384)fail();return Object.freeze({allowedDomains:readInvitationDomains(domains),keyring:validateInvitationKeyring(JSON.parse(keyring))});}catch{fail();}}
