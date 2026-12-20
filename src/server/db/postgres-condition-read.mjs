import { createHash } from 'node:crypto';
import { WorkflowError } from '../../domain/workflow.mjs';
import { validateTenderConditionsCommand, validateTenderConditionsTarget } from '../../domain/tender-conditions.mjs';

const fail = code => { throw new WorkflowError(code); };
const stable = v => Array.isArray(v) ? v.map(stable) : v !== null && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, stable(v[k])])) : v;
const hash = v => createHash('sha256').update(JSON.stringify(stable(v))).digest('hex');
const roles = ['Viewer','Analyst','Reviewer','Admin'], editors = ['Analyst','Reviewer','Admin'], reviewers = ['Reviewer','Admin'];
const commandHash = (p, tenderId, command) => hash({ actorId: p.actorId, tenderId, command });
export const storedSql = `SELECT c.*,r.payload_hash canonical_source_hash FROM tender_condition_revision c
 LEFT JOIN tender_revision r ON r.entity_id=c.tender_id AND r.id=c.source_revision`;
export function conditionOutput(row, target) {
  if (!row) return null;
  const v = row.payload;
  try {
    validateTenderConditionsTarget({ principal: { organizationId: row.organization_id, actorId: row.actor_id }, tenderId: row.tender_id });
    if (row.organization_id !== target.principal.organizationId || row.tender_id !== target.tenderId || !Number.isInteger(row.version) || row.version < 1 || row.version > 2147483647 || !editors.includes(row.actor_role) ||
        !v || Object.keys(v).sort().join(',') !== 'groups,reason,sourcePayloadHash,sourceRevision,status' || v.sourceRevision !== row.source_revision || !/^[0-9a-f]{64}$/.test(v.sourcePayloadHash) || v.sourcePayloadHash !== row.canonical_source_hash ||
        !['DRAFT','APPROVED','REVOKED'].includes(v.status) || v.status !== 'DRAFT' && !reviewers.includes(row.actor_role) || row.payload_hash !== hash(v) || !(row.created_at instanceof Date) || !Number.isFinite(row.created_at.getTime())) fail('STATE_INVALID');
    const type = v.status === 'DRAFT' ? 'SAVE_DRAFT' : v.status === 'APPROVED' ? 'APPROVE' : 'REVOKE';
    const c = validateTenderConditionsCommand({ requestId: row.request_id, expectedVersion: row.version - 1, sourceRevision: row.source_revision, type, payload: type === 'SAVE_DRAFT' ? { groups: v.groups } : { reason: v.reason } });
    validateTenderConditionsCommand({ ...c, type: 'SAVE_DRAFT', payload: { groups: v.groups } });
    if (v.status === 'DRAFT' && v.reason !== null || row.command_hash !== commandHash({ actorId: row.actor_id }, row.tender_id, c)) fail('STATE_INVALID');
  } catch { fail('STATE_INVALID'); }
  return { scope: 'HUMAN_TRANSCRIPTION_NOT_LEGAL_ELIGIBILITY', version: row.version, ...structuredClone(v), payloadHash: row.payload_hash, recordedAt: row.created_at.toISOString(), actorId: row.actor_id, actorRole: row.actor_role };
}

export async function readLatestCondition(q, target) {
  return conditionOutput((await q(`${storedSql} WHERE c.organization_id=$1 AND c.tender_id=$2 ORDER BY c.version DESC LIMIT 1`, [target.principal.organizationId,target.tenderId])).rows[0], target);
}
// Internal: caller has validated canonical source and owns membership+RR.
export async function readConditionInTransaction(q, target, current) {
  const r=await readLatestCondition(q,target), sourceRevision=current.tender.source.revisionId;
  if(r?.sourceRevision===sourceRevision&&r.sourcePayloadHash!==current.payloadHash)fail('STATE_INVALID');
  const conflicted=(await q("SELECT EXISTS(SELECT 1 FROM tender_revision WHERE entity_id=$1 AND disposition='CONFLICT') conflicted",[target.tenderId])).rows[0]?.conflicted;
  if(typeof conflicted!=='boolean')fail('STATE_INVALID');
  return {sourceRevision,sourceStatus:conflicted?'CONFLICT':'CURRENT',requirements:r&&{...r,effectiveStatus:r.sourceRevision!==sourceRevision?'STALE_SOURCE':conflicted?'CONFLICT_SOURCE':r.status}};
}
