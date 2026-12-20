import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';

// Compare every recorded migration and checksum, not a stale total-only count.
export async function assertMigrationManifest(pool){
 const root=new URL('../../src/server/db/migrations/',import.meta.url);
 const expected=await Promise.all((await readdir(root)).filter(name=>name.endsWith('.sql')).sort().map(async version=>({
  version,checksum:createHash('sha256').update(JSON.stringify(await readFile(new URL(version,root),'utf8'))).digest('hex')
 })));
 assert.deepEqual((await pool.query('SELECT version,checksum FROM schema_migration ORDER BY version')).rows,expected);
}
