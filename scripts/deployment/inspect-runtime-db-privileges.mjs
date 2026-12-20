// Read-only metadata inventory, executed from the fixed operating app via stdin.
import pg from 'pg';
import os from 'node:os';
if(process.argv[2]!=='--inspect'||process.platform!=='linux'||os.hostname()!=='qa-host-example'||os.userInfo().username!=='exampleuser'||process.getuid()!==1000||process.geteuid()!==1000||process.cwd()!=='/home/exampleuser/example/projects/bidwise-internal/app')throw new Error('INSPECTION_TARGET_REFUSED');
const pool=new pg.Pool({host:'/home/exampleuser/example/projects/bidwise-internal/socket',port:55439,database:'bidwise_internal',user:'exampleuser',max:1,connectionTimeoutMillis:5000,query_timeout:10000,password:()=>{throw new Error('PEER_REQUIRED');}});
let client,report,failure;
try{
 client=await pool.connect();
 await client.query('BEGIN READ ONLY');
 await client.query("SET LOCAL statement_timeout='8s'");
 const target=(await client.query("SELECT current_user,current_database() database,current_setting('port') port,current_setting('server_version_num') version")).rows[0];
 if(target.current_user!=='exampleuser'||target.database!=='bidwise_internal'||target.port!=='55439'||!target.version.startsWith('16'))throw new Error('DB_TARGET_REFUSED');
 const queries={
  roles:"SELECT rolname,rolsuper,rolcreatedb,rolcreaterole,rolcanlogin,rolinherit,rolreplication,rolbypassrls,rolconnlimit,rolvaliduntil IS NOT NULL AS has_expiry FROM pg_roles ORDER BY rolname",
  memberships:"SELECT parent.rolname AS role_name,member.rolname AS member_name,am.admin_option FROM pg_auth_members am JOIN pg_roles parent ON parent.oid=am.roleid JOIN pg_roles member ON member.oid=am.member ORDER BY 1,2",
  runtimeRole:"SELECT rolname,rolsuper,rolcreatedb,rolcreaterole,rolcanlogin,rolinherit,rolreplication,rolbypassrls FROM pg_roles WHERE rolname='bidwise_runtime'",
  publicDatabasePrivileges:"SELECT a.privilege_type,a.is_grantable FROM pg_database d CROSS JOIN LATERAL aclexplode(coalesce(d.datacl,acldefault('d',d.datdba))) a WHERE d.datname=current_database() AND a.grantee=0 ORDER BY 1",
  publicSchemaPrivileges:"SELECT a.privilege_type,a.is_grantable FROM pg_namespace n CROSS JOIN LATERAL aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner))) a WHERE n.nspname='public' AND a.grantee=0 ORDER BY 1",
  relations:"SELECT c.relname,c.relkind,c.relrowsecurity,c.relforcerowsecurity,pg_get_userbyid(c.relowner)='exampleuser' owner_is_jm FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p','S','v','m') ORDER BY c.relname",
  columns:"SELECT table_name,column_name,data_type,is_nullable FROM information_schema.columns WHERE table_schema='public' ORDER BY table_name,ordinal_position",
  publicTablePrivileges:"SELECT c.relname,a.privilege_type,a.is_grantable FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault(CASE WHEN c.relkind='S' THEN 'S'::\"char\" ELSE 'r'::\"char\" END,c.relowner))) a WHERE n.nspname='public' AND c.relkind IN ('r','p','S','v','m') AND a.grantee=0 ORDER BY 1,2",
  functions:"SELECT p.proname,pg_get_function_identity_arguments(p.oid) arguments,p.prosecdef security_definer,EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') public_execute FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' ORDER BY 1,2",
  hbaRules:"SELECT rule_number,type,database,user_name,address,netmask,auth_method,error FROM pg_hba_file_rules ORDER BY rule_number"
 };
 report={status:'READ_ONLY_PRIVILEGE_INVENTORY',observedAt:new Date().toISOString(),target};
 for(const [name,sql] of Object.entries(queries))report[name]=(await client.query(sql)).rows;
 await client.query('ROLLBACK');
}catch(e){failure=e.code||'INSPECTION_FAILED';}
finally{if(client)client.release();try{await pool.end();}catch{failure='POOL_CLOSE_FAILED';}}
if(failure){console.error('PRIVILEGE_INSPECTION_FAILED: '+failure);process.exitCode=1;}else console.log(JSON.stringify(report,null,2));
