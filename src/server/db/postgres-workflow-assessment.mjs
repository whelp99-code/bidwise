import { WorkflowError } from '../../domain/workflow.mjs';
import { readCanonicalTenderInTransaction } from './postgres-workspace.mjs';
import { readCompanyInTransaction } from './postgres-company-profile.mjs';
import { readConditionInTransaction } from './postgres-condition-read.mjs';
import { projectWorkspaceRules } from '../workspace-rules.mjs';

const keys = ['version','evaluationId','evaluatedAt','rulesetVersion','scoreAdapterVersion','companySnapshotHash','profileVersion','conditionVersion','conditionPayloadHash','conditionSourceRevision','conditionEffectiveStatus','sourceStatus'];
const digest = v => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const nullableVersion = v => v === null || Number.isInteger(v) && v > 0;
export function validateWorkflowAssessment(value) {
  const utc = v => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
  const label = v => typeof v === 'string' && /^[a-z0-9+-]{1,100}$/.test(v);
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).length !== keys.length || !keys.every(k => Object.hasOwn(value,k)) || value.version !== 1 || !utc(value.evaluatedAt) || !digest(value.companySnapshotHash) || !nullableVersion(value.profileVersion) || !nullableVersion(value.conditionVersion) || !['CURRENT','CONFLICT'].includes(value.sourceStatus) ||
      (value.conditionVersion === null ? value.conditionPayloadHash !== null || value.conditionSourceRevision !== null || value.conditionEffectiveStatus !== null : !digest(value.conditionPayloadHash) || typeof value.conditionSourceRevision !== 'string' || value.conditionSourceRevision.length < 1 || value.conditionSourceRevision.length > 200 || !['DRAFT','APPROVED','REVOKED','STALE_SOURCE','CONFLICT_SOURCE'].includes(value.conditionEffectiveStatus)) ||
      (value.profileVersion === null ? value.evaluationId !== null || value.rulesetVersion !== null || value.scoreAdapterVersion !== null : !digest(value.evaluationId) || !label(value.rulesetVersion) || !label(value.scoreAdapterVersion))) throw new WorkflowError('STATE_INVALID');
  return value;
}

// Internal only. Caller holds organization FOR SHARE (blocks profile/review/condition
// writers) and current tender/revision FOR SHARE (blocks ingestion) until COMMIT.
// This is not the injectable provider: no DB handle or private evidence leaves here.
export async function readWorkflowAssessment(client, { principal, tenderId, revisionId, role, evaluationAt }) {
  const current = await readCanonicalTenderInTransaction(client, { organizationId: principal.organizationId, tenderId, role });
  if (current.tender.source.revisionId !== revisionId) throw new WorkflowError('STALE_SOURCE');
  const query = (sql,args) => client.query(sql,args);
  const company = await readCompanyInTransaction(query,principal,evaluationAt);
  const conditions = await readConditionInTransaction(query,{principal,tenderId},current);
  // Agency affects a soft factor only; it cannot alter hard eligibility. Read it
  // from the same locked, validated canonical source rather than from a request.
  const raw = (await client.query('SELECT record FROM tender WHERE id=$1',[tenderId])).rows[0]?.record?.raw;
  const code = raw?.ntceInsttCd;
  const agencyCode = typeof code === 'string' && code.length > 0 && code.length <= 200 && code === code.trim() && !/[\u0000-\u001f\u007f]/.test(code) ? code : null;
  const derived = projectWorkspaceRules({ item: current.tender, company, conditions, evaluationAt, agencyCode });
  const assessment = validateWorkflowAssessment({ version:1, evaluationId:derived.evaluationId ?? null, evaluatedAt:evaluationAt,
    rulesetVersion:derived.rulesetVersion ?? null, scoreAdapterVersion:derived.scoreAdapterVersion ?? null,
    companySnapshotHash:company.snapshotHash, profileVersion:company.profile?.version ?? null,
    conditionVersion:conditions.requirements?.version ?? null, conditionPayloadHash:conditions.requirements?.payloadHash ?? null,
    conditionSourceRevision:conditions.requirements?.sourceRevision ?? null, conditionEffectiveStatus:conditions.requirements?.effectiveStatus ?? null, sourceStatus:conditions.sourceStatus });
  return { evidence:{revisionId,eligibility:derived.eligibility,award:{status:'UNKNOWN',awardId:null},cancel:{status:'UNKNOWN',sourceRecordId:null}}, assessment };
}
