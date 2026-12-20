import { Pool } from 'pg';
import { reconcileWorkflowCancellations } from '../src/server/workflow-cancellations.mjs';

// Explicit operator invocation; DATABASE_URL is server-side only. Never migrate,
// create a System principal or log connection strings / API credentials.
let pool;
try {
  const args=process.argv.slice(2);
  if (args[0] !== '--run' || !(args.length===1 || args.length===3 && args[1]==='--after' && args[2].length>0)) throw new Error('INVALID_INPUT');
  if (!process.env.DATABASE_URL) throw new Error('DB_CONFIG_MISSING');
  pool = new Pool({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:5000,max:2});
  pool.on('error',()=>{});
  const result = await reconcileWorkflowCancellations({pool,principal:{organizationId:process.env.WORKFLOW_SYSTEM_ORGANIZATION_ID,actorId:process.env.WORKFLOW_SYSTEM_ACTOR_ID},afterId:args[2]??null});
  console.log(JSON.stringify(result));
  process.exitCode = result.status === 'SUCCEEDED' ? 0 : 1;
} catch (error) {
  const code = ['VALIDATION_ERROR','NOT_FOUND','FORBIDDEN','DB_UNAVAILABLE'].includes(error?.code) ? error.code : 'WORKFLOW_CANCELLATION_FAILED';
  console.error(JSON.stringify({status:'FAILED',code})); process.exitCode=1;
} finally { await pool?.end().catch(()=>{process.exitCode=1;}); }
