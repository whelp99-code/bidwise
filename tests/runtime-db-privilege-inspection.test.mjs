import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../scripts/deployment/inspect-runtime-db-privileges.mjs', import.meta.url), 'utf8');

test('read-only privilege inventory includes role, membership and HBA metadata without secrets', () => {
  assert.match(source, /roles:\"SELECT .*FROM pg_roles ORDER BY rolname\"/s);
  assert.match(source, /memberships:\"SELECT .*FROM pg_auth_members/s);
  assert.match(source, /hbaRules:\"SELECT .*FROM pg_hba_file_rules/s);
  assert.match(source, /BEGIN READ ONLY/);
  assert.match(source, /ROLLBACK/);
  assert.doesNotMatch(source, /rolpassword/);
  assert.doesNotMatch(source, /pg_authid/);
  assert.doesNotMatch(source, /DATA_GO_KR_SERVICE_KEY|OPENAI_API_KEY|SECRET_KEY/);
});
