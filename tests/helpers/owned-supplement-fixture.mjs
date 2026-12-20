import pg from 'pg';
import {createOwnedWorkspaceDatabase} from './owned-workspace-database.mjs';

// Test-only ownership wrapper. Secondary pools always connect to this fixture;
// every secondary close settles before the database owner attempts disposal.
export async function createOwnedSupplementFixture({registerCleanup,createOwned=createOwnedWorkspaceDatabase,Pool=pg.Pool}={}){
 if(typeof registerCleanup!=='function')throw Error('SUPPLEMENT_CLEANUP_REQUIRED');
 const owned=await createOwned(),children=new Set();let closing;
 const close=()=>closing??=(async()=>{
  const results=await Promise.allSettled([...children].map(p=>p.end()));
  try{await owned.dispose();}catch(error){results.push({status:'rejected',reason:error});}
  const failures=results.filter(r=>r.status==='rejected');
  if(failures.length)throw new AggregateError(failures.map(r=>r.reason),'SUPPLEMENT_FIXTURE_CLEANUP_FAILED');
 })();
 try{registerCleanup(close);}catch(error){await close();throw error;}
 const createPool=(options={})=>{
  if(closing)throw Error('SUPPLEMENT_FIXTURE_CLOSED');
  if(!options||typeof options!=='object'||Array.isArray(options)||Object.keys(options).some(k=>!['max','application_name'].includes(k)))throw Error('SUPPLEMENT_CHILD_OPTIONS_INVALID');
  const max=options.max,applicationName=options.application_name;
  if(max!==undefined&&max!==1||applicationName!==undefined&&(typeof applicationName!=='string'||!/^b2a2-[a-z0-9-]{1,50}$/.test(applicationName)))throw Error('SUPPLEMENT_CHILD_OPTIONS_INVALID');
  const p=new Pool({...owned.target,...(max===undefined?{}:{max}),...(applicationName===undefined?{}:{application_name:applicationName})}),end=p.end.bind(p);let ended;
  p.end=()=>ended??=Promise.resolve().then(end);children.add(p);return p;
 };
 return {pool:owned.pool,name:owned.target.database,createPool,close,reset:async()=>{
  const rows=(await owned.pool.query('SELECT current_database() name')).rows;
  if(rows.length!==1||rows[0].name!==owned.target.database)throw Error('SUPPLEMENT_FIXTURE_IDENTITY_CHANGED');
  // Already-empty template0 database. No schema reset on an existing database.
 }};
}
