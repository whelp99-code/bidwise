import { open, mkdir, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';

export async function preparePrivateBackupDirectory(path) {
  try { await mkdir(path, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid()) {
    throw new Error('UNTRUSTED_BACKUP_DIRECTORY');
  }
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const actual = await directory.stat();
    if (actual.ino !== info.ino || actual.dev !== info.dev || actual.uid !== process.getuid()) {
      throw new Error('BACKUP_DIRECTORY_CHANGED');
    }
    await directory.chmod(0o700);
  } finally { await directory.close(); }
}

// Reserve a new private destination before pg_dump opens it. Never overwrite
// an existing file or follow an existing symlink at the destination.
export async function reservePrivateBackupFile(path) {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.chmod(0o600);
  } finally {
    await file.close();
  }
}
