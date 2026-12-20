import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ENTITY_KINDS, ENTITY_TABLES, entityTable, entityCategory } from '../src/server/ingestion/entity-tables.mjs';

test('entityTable allows only tender, award and contract', () => {
  assert.deepEqual([...ENTITY_KINDS], ['tender', 'award', 'contract']);
  for (const kind of ENTITY_KINDS) {
    assert.equal(entityTable(kind), kind);
    assert.equal(entityCategory(kind), `${kind}s`);
    assert.equal(ENTITY_TABLES[kind], kind);
  }
});

test('entityTable rejects unknown or injectable kinds', () => {
  for (const kind of ['pg_user', 'source_fetch', 'tender;drop table tender', 'TENDER', '', null, undefined, 1]) {
    assert.throws(() => entityTable(kind), (error) => error?.code === 'NORMALIZATION_FAILED');
    assert.throws(() => entityCategory(kind), (error) => error?.code === 'NORMALIZATION_FAILED');
  }
});

test('runtime SQL interpolates only entityTable-resolved identifiers', () => {
  const files = [
    'src/server/ingestion/postgres-sync.mjs',
    'src/server/db/postgres-live.mjs',
    'src/server/db/postgres-award-link.mjs',
    'src/server/db/postgres-contract-links.mjs',
  ];
  for (const file of files) {
    const source = fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
    assert.match(source, /entityTable\(/);
    assert.doesNotMatch(source, /INSERT INTO \$\{kind\}/);
    assert.doesNotMatch(source, /FROM \$\{kind\}/);
    assert.doesNotMatch(source, /UPDATE \$\{kind\}/);
  }
  const liveSync = fs.readFileSync(new URL('../src/server/ingestion/live-sync.mjs', import.meta.url), 'utf8');
  assert.match(liveSync, /entityCategory/);
  assert.doesNotMatch(liveSync, /const category = \(kind\) => `\$\{kind\}s`/);
});
