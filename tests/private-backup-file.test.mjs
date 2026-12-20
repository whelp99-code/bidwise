import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile, readFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reservePrivateBackupFile, preparePrivateBackupDirectory } from '../scripts/deployment/private-backup-file.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bidwise-private-backup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('private backup directory is created and reusable', async t => {
  const path = join(await fixture(t), 'backups');
  await preparePrivateBackupDirectory(path);
  await preparePrivateBackupDirectory(path);
  assert.equal((await stat(path)).mode & 0o777, 0o700);
});

test('directory symlink is rejected without chmod of target', async t => {
  const dir = await fixture(t);
  const path = join(dir, 'backups');
  const before = (await stat(dir)).mode;
  await symlink(dir, path);
  await assert.rejects(preparePrivateBackupDirectory(path), /UNTRUSTED_BACKUP_DIRECTORY/);
  assert.equal((await stat(dir)).mode, before);
});

test('regular file cannot become a backup directory', async t => {
  const path = join(await fixture(t), 'backups');
  await writeFile(path, 'preserve');
  await assert.rejects(preparePrivateBackupDirectory(path), /UNTRUSTED_BACKUP_DIRECTORY/);
  assert.equal(await readFile(path, 'utf8'), 'preserve');
});

test('backup destination exists with private permissions before any dump bytes', async t => {
  const path = join(await fixture(t), 'backup.dump');
  await reservePrivateBackupFile(path);
  const info = await stat(path);
  assert.equal(info.mode & 0o777, 0o600);
  assert.equal(info.size, 0);
  await writeFile(path, 'synthetic dump');
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test('existing backup is rejected without changing contents', async t => {
  const path = join(await fixture(t), 'backup.dump');
  await writeFile(path, 'preserve');
  await assert.rejects(reservePrivateBackupFile(path), { code: 'EEXIST' });
  assert.equal(await readFile(path, 'utf8'), 'preserve');
});

test('symlink destination is rejected without touching its target', async t => {
  const dir = await fixture(t);
  const target = join(dir, 'original');
  const path = join(dir, 'backup.dump');
  await writeFile(target, 'preserve');
  await symlink(target, path);
  await assert.rejects(reservePrivateBackupFile(path), { code: 'EEXIST' });
  assert.equal(await readFile(target, 'utf8'), 'preserve');
});

test('missing parent fails closed', async t => {
  const path = join(await fixture(t), 'missing', 'backup.dump');
  await assert.rejects(reservePrivateBackupFile(path), { code: 'ENOENT' });
});
