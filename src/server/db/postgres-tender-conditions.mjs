import { createHash } from 'node:crypto';
import { WorkflowError } from '../../domain/workflow.mjs';
import { validateTenderConditionsCommand, validateTenderConditionsTarget } from '../../domain/tender-conditions.mjs';
import { readCanonicalTenderInTransaction } from './postgres-workspace.mjs';
import { storedSql, conditionOutput as output, readLatestCondition, readConditionInTransaction } from './postgres-condition-read.mjs';
const fail=code=>{throw new WorkflowError(code);};
const stable=v=>Array.isArray(v)?v.map(stable):v!==null&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
const hash=v=>createHash('sha256').update(JSON.stringify(stable(v))).digest('hex');
const roles=['Viewer','Analyst','Reviewer','Admin'],editors=['Analyst','Reviewer','Admin'],reviewers=['Reviewer','Admin'];
const commandHash=(p,tenderId,command)=>hash({actorId:p.actorId,tenderId,command});
export function createPostgresTenderConditionsRepository({ pool } = {}) {
  if (typeof pool?.connect !== 'function') throw new TypeError('CONDITIONS_CONFIG_INVALID');
  async function work(target, c, callback) {
    let client, timer, expired = false, poisoned = false, begun = false;
    const connecting = Promise.resolve().then(() => pool.connect());
    void connecting.then(late => { if (expired) { try { late.release(new Error('conditions late acquire')); } catch {} } }, () => undefined);
    const onError = () => { poisoned = true; };
    try {
      client = await Promise.race([connecting, new Promise((_, reject) => { timer = setTimeout(() => { expired = true; reject(new WorkflowError('DB_UNAVAILABLE')); }, 5000); })]);
      clearTimeout(timer); client.on('error', onError);
      const q = async (text, values = []) => {
        if (poisoned) fail('DB_UNAVAILABLE');
        try { const r = await client.query({ text, values, query_timeout: 6000 }); if (poisoned) fail('DB_UNAVAILABLE'); return r; }
        catch (e) { poisoned = true; throw e; }
      };
      await q(c ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); begun = true;
      await q("SET LOCAL statement_timeout='5s'"); await q("SET LOCAL lock_timeout='2s'"); await q("SET LOCAL idle_in_transaction_session_timeout='10s'");
      const p = target.principal;
      if (c && !(await q('SELECT id FROM organization WHERE id=$1 FOR UPDATE', [p.organizationId])).rowCount) fail('NOT_FOUND');
      const role = (await q(`SELECT role FROM workflow_member WHERE organization_id=$1 AND actor_id=$2 AND active=true${c ? ' FOR SHARE' : ''}`, [p.organizationId,p.actorId])).rows[0]?.role;
      if (!roles.includes(role)) fail('NOT_FOUND');
      if (c && !(c.type === 'SAVE_DRAFT' ? editors : reviewers).includes(role)) fail('FORBIDDEN');
      const current = await readCanonicalTenderInTransaction({ query: q }, { organizationId: p.organizationId, tenderId: target.tenderId, role, lock: !!c });
      // The collector locks the tender before adding any revision, including conflicts.
      current.conflicted = (await q("SELECT EXISTS(SELECT 1 FROM tender_revision WHERE entity_id=$1 AND disposition='CONFLICT') conflicted", [target.tenderId])).rows[0]?.conflicted;
      if (typeof current.conflicted !== 'boolean') fail('STATE_INVALID');
      const result = await callback(q, role, current);
      const commit = await q('COMMIT'); begun = false; if (commit.command !== 'COMMIT') fail('DB_UNAVAILABLE');
      return result;
    } catch (e) {
      if (client && begun) { try { await client.query({ text: 'ROLLBACK', query_timeout: 6000 }); } catch { poisoned = true; e = new WorkflowError('DB_UNAVAILABLE'); } }
      if (e instanceof WorkflowError) throw e;
      fail('DB_UNAVAILABLE');
    } finally {
      clearTimeout(timer);
      if (client) { client.removeListener('error', onError); try { client.release(poisoned ? new Error('conditions client discarded') : undefined); } catch { fail('DB_UNAVAILABLE'); } }
    }
  }
  const latest = readLatestCondition;
  async function get(raw) {
    const t = validateTenderConditionsTarget(raw);
    return work(t, null, async (q, role, current) => {
      return { organizationId:t.principal.organizationId,tenderId:t.tenderId,...await readConditionInTransaction(q,t,current),capabilities:{edit:editors.includes(role),review:reviewers.includes(role)} };
    });
  }
  async function execute({ principal, tenderId, command } = {}) {
    const t = validateTenderConditionsTarget({ principal, tenderId }), c = validateTenderConditionsCommand(command);
    const digest = commandHash(t.principal, tenderId, c);
    return work(t, c, async (q, role, current) => {
      const old = (await q(`${storedSql} WHERE c.organization_id=$1 AND c.request_id=$2`, [t.principal.organizationId,c.requestId])).rows[0];
      if (old) { if (old.command_hash !== digest) fail('IDEMPOTENCY_CONFLICT'); return { recorded: output(old, t) }; }
      if (current.tender.source.revisionId !== c.sourceRevision) fail('STALE_SOURCE');
      if (c.type === 'APPROVE' && current.conflicted) fail('STALE_SOURCE');
      const previous = await latest(q, t);
      if ((previous?.version ?? 0) !== c.expectedVersion) fail('STALE_VERSION');
      if (c.type !== 'SAVE_DRAFT' && previous?.sourceRevision !== c.sourceRevision) fail('STALE_SOURCE');
      if (c.type !== 'SAVE_DRAFT' && previous.sourcePayloadHash !== current.payloadHash) fail('STATE_INVALID');
      if (c.type === 'APPROVE' && previous.status !== 'DRAFT' || c.type === 'REVOKE' && previous.status !== 'APPROVED') fail('INVALID_TRANSITION');
      const payload = { sourceRevision: c.sourceRevision, sourcePayloadHash: current.payloadHash, status: c.type === 'SAVE_DRAFT' ? 'DRAFT' : c.type === 'APPROVE' ? 'APPROVED' : 'REVOKED',
        groups: c.type === 'SAVE_DRAFT' ? c.payload.groups : previous.groups, reason: c.type === 'SAVE_DRAFT' ? null : c.payload.reason };
      const row = (await q('INSERT INTO tender_condition_revision(organization_id,tender_id,version,source_revision,actor_id,actor_role,request_id,command_hash,payload_hash,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *', [t.principal.organizationId,tenderId,c.expectedVersion + 1,c.sourceRevision,t.principal.actorId,role,c.requestId,digest,hash(payload),payload])).rows[0];
      return { recorded: output({ ...row, canonical_source_hash: current.payloadHash }, t) };
    });
  }
  return { get, execute };
}
