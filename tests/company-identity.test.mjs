import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { validateCompanyIdentityCommand } from '../src/domain/company-identity.mjs';
import { createCompanyIdentityCodec, companyIdentitySecretFromEnvironment } from '../src/server/company-identity-codec.mjs';

const org='11111111-1111-4111-8111-111111111111';
const approve=()=>({requestId:randomUUID(),expectedVersion:0,action:'APPROVE',payload:{businessRegistrationNumber:'0123456789',evidenceId:randomUUID(),reason:'증빙 대조',validUntil:'2027-01-01T00:00:00.000Z',acknowledged:true}});
test('SESSION identity config rejects known portal/session key reuse before DB initialization',()=>{
 const key='ab'.repeat(32);assert.equal(companyIdentitySecretFromEnvironment({}),undefined);
 assert.equal(companyIdentitySecretFromEnvironment({COMPANY_IDENTITY_HMAC_KEY:key,SESSION_AUTH_SECRET:'distinct'}),key);
 for(const field of ['SESSION_AUTH_SECRET','DATA_GO_KR_SERVICE_KEY'])assert.throws(()=>companyIdentitySecretFromEnvironment({COMPANY_IDENTITY_HMAC_KEY:key,[field]:key.toUpperCase()}),/IDENTITY_CONFIG_INVALID/);
});
test('identity approval is strict detached JSON; ten digits are format only, never numeric coercion',()=>{
 const raw=approve(),copy=validateCompanyIdentityCommand(raw);raw.payload.reason='changed';assert.equal(copy.payload.reason,'증빙 대조');
 for(const change of [c=>c.payload.businessRegistrationNumber=1234567890,c=>c.payload.businessRegistrationNumber='012-34-56789',c=>c.payload.acknowledged=false,c=>c.payload.verified=true,c=>c.payload.validUntil='2027-02-30T00:00:00.000Z',c=>c.expectedVersion=-1,c=>Object.defineProperty(c.payload,'reason',{get(){assert.fail('getter executed');},enumerable:true}),c=>Object.defineProperty(c,'hidden',{value:1}),c=>c.payload=[]]){
  const c=approve();change(c);assert.throws(()=>validateCompanyIdentityCommand(c),{code:'VALIDATION_ERROR'});
 }
 assert.deepEqual(validateCompanyIdentityCommand({requestId:randomUUID(),expectedVersion:1,action:'REVOKE',payload:{reason:'철회'}}).payload,{reason:'철회'});
});
test('identity fingerprints are server keyed, organization scoped, purpose isolated, and rotate fail closed',()=>{
 const a=createCompanyIdentityCodec('ab'.repeat(32)),b=createCompanyIdentityCodec('cd'.repeat(32));
 const fp=a.fingerprint(org,'0123456789');assert.match(fp,/^[a-f0-9]{64}$/);assert.notEqual(fp,a.keyId);
 assert.equal(fp,a.fingerprint(org,'0123456789'));assert.notEqual(fp,b.fingerprint(org,'0123456789'));
 assert.notEqual(fp,a.fingerprint('22222222-2222-4222-8222-222222222222','0123456789'));
 assert.equal(a.matches({organizationId:org,businessRegistrationNumber:'0123456789',fingerprint:fp,keyId:a.keyId}),true);
 assert.equal(b.matches({organizationId:org,businessRegistrationNumber:'0123456789',fingerprint:fp,keyId:a.keyId}),false);
 assert.throws(()=>a.fingerprint(org,1234567890),{code:'VALIDATION_ERROR'});
 assert.equal(createCompanyIdentityCodec().configured,false);
 assert.throws(()=>createCompanyIdentityCodec().fingerprint(org,'0123456789'),{code:'EVIDENCE_UNAVAILABLE'});
 for(const key of ['x','ab'.repeat(31),42,'AB'.repeat(32)])assert.throws(()=>createCompanyIdentityCodec(key),/IDENTITY_CONFIG_INVALID/);
});
