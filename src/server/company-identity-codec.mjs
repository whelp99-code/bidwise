import { createHmac, createSecretKey, timingSafeEqual } from 'node:crypto';
import { WorkflowError } from '../domain/workflow.mjs';
import { isBusinessRegistrationNumber } from '../domain/company-identity.mjs';
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
// Validate at SESSION startup, before opening a pool. Missing identity key keeps
// read/revoke available, but cannot approve. Reject known configured key reuse.
export function companyIdentitySecretFromEnvironment(env){
 const value=env.COMPANY_IDENTITY_HMAC_KEY;
 createCompanyIdentityCodec(value);
 if(value&&[env.SESSION_AUTH_SECRET,env.DATA_GO_KR_SERVICE_KEY].some(v=>typeof v==='string'&&v.trim().toLowerCase()===value))throw new TypeError('IDENTITY_CONFIG_INVALID');
 return value;
}
// Dedicated 32-byte random key. Never reuse a portal or session secret. Neither
// the key nor these fingerprints belong in API responses, logs or AI prompts.
export function createCompanyIdentityCodec(secret){
 if(secret!==undefined&&secret!==''&&(typeof secret!=='string'||!/^[a-f0-9]{64}$/.test(secret)))throw new TypeError('IDENTITY_CONFIG_INVALID');
 const key=secret?createSecretKey(Buffer.from(secret,'hex')):null;
 const mac=v=>createHmac('sha256',key).update(JSON.stringify(v)).digest('hex');
 const keyId=key?mac(['bidwise/company-identity/key-id/v1']):null;
 function fingerprint(organizationId,number){
  if(!uuid(organizationId)||!isBusinessRegistrationNumber(number))throw new WorkflowError('VALIDATION_ERROR');
  if(!key)throw new WorkflowError('EVIDENCE_UNAVAILABLE');
  return mac(['bidwise/company-identity/number/v1',organizationId,number]);
 }
 return Object.freeze({configured:!!key,keyId,fingerprint,
  matches({organizationId,businessRegistrationNumber,fingerprint:expected,keyId:expectedKey}){
   if(!key||keyId!==expectedKey||!digest(expected))return false;
   return timingSafeEqual(Buffer.from(fingerprint(organizationId,businessRegistrationNumber),'hex'),Buffer.from(expected,'hex'));
  }});
}
