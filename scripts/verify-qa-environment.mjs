import {access, constants, lstat} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {QA_TARGET} from './lib/qa-workspace-guard.mjs';

export async function inspectQaEnvironment(env = process.env, fs = {access, lstat}) {
  const envMatches = env.PGTEST_HOST === QA_TARGET.host
    && env.PGTEST_PORT === QA_TARGET.port
    && env.PGWORKFLOW_TEST_DATABASE === QA_TARGET.database;
  let socket = {status: 'MISSING'};
  try {
    const stat = await fs.lstat(QA_TARGET.host);
    if (stat.isSocket()) {
      socket = {status: 'PRESENT', path: QA_TARGET.host};
      await fs.access(QA_TARGET.host, constants.R_OK | constants.W_OK);
    } else if (stat.isDirectory()) {
      const portSocket = `${QA_TARGET.host}/.s.PGSQL.${QA_TARGET.port}`;
      const portStat = await fs.lstat(portSocket);
      socket = {status: portStat.isSocket() ? 'PRESENT' : 'WRONG_TYPE', path: portSocket};
      if (portStat.isSocket()) await fs.access(portSocket, constants.R_OK | constants.W_OK);
    } else {
      socket = {status: 'WRONG_TYPE'};
    }
  } catch (error) {
    socket = {status: error.code === 'ENOENT' ? 'MISSING' : 'INACCESSIBLE'};
  }
  const status = envMatches && socket.status === 'PRESENT' ? 'READY_FOR_LINUX_QA' : 'NOT_READY';
  return {status, target: QA_TARGET, environment: envMatches ? 'MATCH' : 'MISMATCH', socket};
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await inspectQaEnvironment();
  console.log(JSON.stringify(result));
  process.exitCode = result.status === 'READY_FOR_LINUX_QA' ? 0 : 2;
}
