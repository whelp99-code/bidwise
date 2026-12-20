import { createHash } from 'node:crypto';
import { createCompanyIdentityMethods } from './postgres-company-identity.mjs';
import { WorkflowError } from '../../domain/workflow.mjs';
import { deriveScopedCompanyMetrics } from '../../domain/company-metrics.mjs';
import { validateCompanyProfile, validateCompanyProfilePrincipal, validateCompanyProfileCommand, validateCompanyEvidenceCommand, validateCompanyReviewCommand } from '../../domain/company-profile.mjs';

const fail = code => { throw new WorkflowError(code); };
const stable = value => Array.isArray(value) ? value.map(stable) : value !== null && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k])])) : value;
const hash = value => createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
const contentHash = value => createHash('sha256').update(value).digest('hex');
const iso = value => { const date = value instanceof Date ? value : new Date(value); if (value == null || !Number.isFinite(date.getTime())) fail('STATE_INVALID'); return date.toISOString(); };
function evidenceOutput(row, organizationId) {
  if (!row || row.organization_id !== organizationId) fail('STATE_INVALID');
  let c;
  try { c = validateCompanyEvidenceCommand({ requestId: row.id, sourceLabel: row.source_label, contentText: row.content_text, rightsConfirmed: true }); validateCompanyProfilePrincipal({ organizationId, actorId: row.actor_id }); } catch { fail('STATE_INVALID'); }
  if (contentHash(c.contentText) !== row.content_hash || hash({ actorId: row.actor_id, command: c }) !== row.command_hash) fail('STATE_INVALID');
  return { id: row.id, kind: 'MANUAL_TRANSCRIPTION', sourceLabel: c.sourceLabel, contentText: c.contentText, contentHash: row.content_hash, registeredBy: row.actor_id, registeredAt: iso(row.created_at), rightsStatus: 'USER_ATTESTED' };
}
// Caller owns membership/transaction. Never return the evidence text to scope readers.
export async function readCompanyEvidenceReference(q, organizationId, evidenceId) {
  const row=(await q('SELECT * FROM company_evidence WHERE organization_id=$1 AND id=$2',[organizationId,evidenceId])).rows[0];
  if(!row)fail('EVIDENCE_UNAVAILABLE');
  const d=evidenceOutput(row,organizationId);
  return {id:d.id,contentHash:d.contentHash};
}
function reviewOutput(row, organizationId, fact, document) {
  let c;
  try { c = validateCompanyReviewCommand({ requestId: row.request_id, profileVersion: row.profile_version, factId: row.fact_id, expectedVersion: row.version - 1, action: row.action, reason: row.reason }); validateCompanyProfilePrincipal({ organizationId, actorId: row.actor_id }); } catch { fail('STATE_INVALID'); }
  if (row.organization_id !== organizationId || !['Reviewer','Admin'].includes(row.actor_role) || hash({ actorId: row.actor_id, command: c }) !== row.command_hash ||
      !fact || fact.id !== row.fact_id || fact.evidenceRef !== row.evidence_id || document.id !== row.evidence_id || document.contentHash !== row.evidence_hash) fail('STATE_INVALID');
  const recordedStatus = row.action === 'APPROVE' ? 'APPROVED' : 'REVOKED';
  return { scope: 'HUMAN_ATTESTATION_NOT_LEGAL_ELIGIBILITY', profileVersion: row.profile_version, factId: row.fact_id, version: row.version, action: row.action, recordedStatus, status: recordedStatus, evidenceId: row.evidence_id, contentHash: row.evidence_hash, reason: row.reason, reviewerId: row.actor_id, reviewedAt: iso(row.created_at) };
}
const effectiveReviewStatus = (review, fact, at) => review.recordedStatus === 'APPROVED' && fact.validUntil !== null && fact.validUntil <= at ? 'EXPIRED' : review.recordedStatus;
function output(row, organizationId) {
  if (!row) return { organizationId, profile: null };
  let profile;
  try { profile = validateCompanyProfile(row.payload); } catch { fail('STATE_INVALID'); }
  if (row.organization_id !== organizationId || !Number.isInteger(row.version) || row.version < 1 || row.payload_hash !== hash(profile) ||
      !['Analyst','Reviewer','Admin'].includes(row.actor_role) || !(row.created_at instanceof Date) || !Number.isFinite(row.created_at.getTime())) fail('STATE_INVALID');
  try { validateCompanyProfilePrincipal({ organizationId, actorId: row.actor_id }); } catch { fail('STATE_INVALID'); }
  return { organizationId, profile: { version: row.version, ...profile, evidenceStatus: 'DECLARED', updatedAt: row.created_at.toISOString(), updatedBy: row.actor_id, updatedByRole: row.actor_role } };
}
async function readReviews(q, p, profile, at) {
    const result = { profileVersion: profile?.version ?? null, scope: 'HUMAN_ATTESTATION_NOT_LEGAL_ELIGIBILITY', items: [] };
    if (!profile) return result;
    const rows = (await q('SELECT DISTINCT ON(r.fact_id) r.*,to_jsonb(d) document FROM company_fact_review r LEFT JOIN company_evidence d ON d.organization_id=r.organization_id AND d.id=r.evidence_id WHERE r.organization_id=$1 AND r.profile_version=$2 ORDER BY r.fact_id,r.version DESC', [p.organizationId,profile.version])).rows;
    if (rows.length > profile.facts.length || rows.some(r => !profile.facts.some(f => f.id === r.fact_id))) fail('STATE_INVALID');
    result.items = profile.facts.map(fact => {
      const row = rows.find(r => r.fact_id === fact.id);
      if (!row) return { factId: fact.id, version: 0, status: 'PENDING', evidenceId: null, contentHash: null, reason: null, reviewerId: null, reviewedAt: null };
      const review = reviewOutput(row, p.organizationId, fact, evidenceOutput(row.document, p.organizationId));
      review.status = effectiveReviewStatus(review, fact, at);
      return review;
    });
    return result;
}
// Internal helper: caller owns validated membership and one read-only RR.
export async function readCompanyInTransaction(q, principal, evaluationAt) {
  const p=validateCompanyProfilePrincipal(principal);
  if(typeof evaluationAt!=='string'||iso(evaluationAt)!==evaluationAt)fail('VALIDATION_ERROR');
  const row=(await q('SELECT * FROM company_profile_revision WHERE organization_id=$1 ORDER BY version DESC LIMIT 1',[p.organizationId])).rows[0];
  const profile=output(row,p.organizationId).profile;
  const reviews=await readReviews(q,p,profile,evaluationAt);
  return {organizationId:p.organizationId,profile,reviews,snapshotHash:hash({organizationId:p.organizationId,profile,reviews})};
}
export function createPostgresCompanyProfileRepository({ pool, identitySecret } = {}) {
  if (typeof pool?.connect !== 'function') throw new TypeError('PROFILE_CONFIG_INVALID');
  async function work(p, write, callback, allowedRoles = null, snapshotClock = false) {
    let client, poisoned = false, begun = false, committed = false, timer, expired = false;
    const onError = () => { poisoned = true; };
    const connecting = Promise.resolve().then(() => pool.connect());
    void connecting.then(late => { if (expired) { try { late.release(new Error('profile late acquire')); } catch {} } }, () => undefined);
    try {
      client = await Promise.race([connecting, new Promise((_, reject) => { timer = setTimeout(() => { expired = true; reject(new WorkflowError('DB_UNAVAILABLE')); }, 5000); })]);
      clearTimeout(timer); client.on('error', onError);
      const q = async (text, values = []) => {
        if (poisoned) fail('DB_UNAVAILABLE');
        try { const result = await client.query({ text, values, query_timeout: 6000 }); if (poisoned) fail('DB_UNAVAILABLE'); return result; }
        catch (error) { poisoned = true; throw error; }
      };
      await q(write ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); begun = true;
      await q("SET LOCAL statement_timeout='5s'"); await q("SET LOCAL lock_timeout='2s'");
      await q("SET LOCAL idle_in_transaction_session_timeout='10s'");
      // For identity GET this first SELECT establishes the RR snapshot, before
      // membership/evidence reads. Never label a later clock as snapshot start.
      const snapshotAt=snapshotClock?iso((await q('SELECT clock_timestamp() at')).rows[0]?.at):null;
      if (write) {
        // Serialize creation too: an absent profile cannot itself be row-locked.
        if (!(await q('SELECT id FROM organization WHERE id=$1 FOR UPDATE', [p.organizationId])).rowCount) fail('NOT_FOUND');
      }
      const role = (await q(`SELECT role FROM workflow_member WHERE organization_id=$1 AND actor_id=$2 AND active=true${write ? ' FOR SHARE' : ''}`, [p.organizationId,p.actorId])).rows[0]?.role;
      if (!role) fail('NOT_FOUND');
      if (allowedRoles && !allowedRoles.includes(role)) fail('FORBIDDEN');
      if (write && !['Analyst','Reviewer','Admin'].includes(role)) fail('FORBIDDEN');
      if (!['Viewer','Analyst','Reviewer','Admin'].includes(role)) fail('NOT_FOUND');
      const result = await callback(q, role, snapshotAt);
      const commit = await q('COMMIT'); committed = true; begun = false;
      if (commit.command !== 'COMMIT' || poisoned) fail('DB_UNAVAILABLE');
      return result;
    } catch (error) {
      if (client && begun && !committed) {
        try { await client.query({ text: 'ROLLBACK', values: [], query_timeout: 6000 }); }
        catch { poisoned = true; error = new WorkflowError('DB_UNAVAILABLE'); }
      }
      if (error instanceof WorkflowError) throw error;
      throw new WorkflowError('DB_UNAVAILABLE');
    } finally {
      clearTimeout(timer);
      if (client) { client.removeListener('error', onError); try { client.release(poisoned ? new Error('profile client discarded') : undefined); } catch { fail('DB_UNAVAILABLE'); } }
    }
  }
  const latest = async (q, p) => (await q('SELECT * FROM company_profile_revision WHERE organization_id=$1 ORDER BY version DESC LIMIT 1', [p.organizationId])).rows[0];
  async function get({ principal } = {}) {
    const p = validateCompanyProfilePrincipal(principal);
    return work(p, false, async (q, role) => ({ ...output(await latest(q, p), p.organizationId),
      capabilities: { edit: ['Analyst','Reviewer','Admin'].includes(role), readEvidence: ['Analyst','Reviewer','Admin'].includes(role), review: ['Reviewer','Admin'].includes(role) } }));
  }
  async function save({ principal, command } = {}) {
    const p = validateCompanyProfilePrincipal(principal), c = validateCompanyProfileCommand(command);
    const commandHash = hash({ actorId: p.actorId, command: c });
    return work(p, true, async (q, role) => {
      const current = output(await latest(q, p), p.organizationId);
      const previous = (await q('SELECT * FROM company_profile_revision WHERE organization_id=$1 AND request_id=$2', [p.organizationId,c.requestId])).rows[0];
      if (previous) {
        if (previous.command_hash !== commandHash) fail('IDEMPOTENCY_CONFLICT');
        return output(previous, p.organizationId);
      }
      if ((current.profile?.version ?? 0) !== c.expectedVersion) fail('STALE_VERSION');
      const row = (await q('INSERT INTO company_profile_revision(organization_id,version,actor_id,actor_role,request_id,command_hash,payload_hash,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',
        [p.organizationId,c.expectedVersion + 1,p.actorId,role,c.requestId,commandHash,hash(c.profile),c.profile])).rows[0];
      return output(row, p.organizationId);
    });
  }
  const editors = ['Analyst','Reviewer','Admin'], reviewers = ['Reviewer','Admin'];
  const evidenceRow = async (q, p, evidenceId) => (await q('SELECT * FROM company_evidence WHERE organization_id=$1 AND id=$2', [p.organizationId,evidenceId])).rows[0];
  async function currentReviewResult(q, p, recorded) {
    const profile = output(await latest(q, p), p.organizationId).profile;
    const result = { ...recorded, effectiveProfileVersion: profile?.version ?? null, effectiveReviewVersion: 0 };
    if (profile?.version !== recorded.profileVersion) return { ...result, status: 'STALE_PROFILE' };
    const fact = profile.facts.find(f => f.id === recorded.factId);
    const row = (await q('SELECT * FROM company_fact_review WHERE organization_id=$1 AND profile_version=$2 AND fact_id=$3 ORDER BY version DESC LIMIT 1', [p.organizationId,profile.version,recorded.factId])).rows[0];
    if (!fact || !row) fail('STATE_INVALID');
    const document = evidenceOutput(await evidenceRow(q, p, fact.evidenceRef), p.organizationId);
    const current = reviewOutput(row, p.organizationId, fact, document);
    const at = iso((await q('SELECT transaction_timestamp() at')).rows[0]?.at);
    return { ...result, status: effectiveReviewStatus(current, fact, at), effectiveReviewVersion: current.version };
  }
  async function registerEvidence({ principal, command } = {}) {
    const p = validateCompanyProfilePrincipal(principal), c = validateCompanyEvidenceCommand(command), digest = hash({ actorId: p.actorId, command: c });
    return work(p, true, async q => {
      const previous = await evidenceRow(q, p, c.requestId);
      if (previous) { if (previous.command_hash !== digest) fail('IDEMPOTENCY_CONFLICT'); return evidenceOutput(previous, p.organizationId); }
      const row = (await q('INSERT INTO company_evidence(organization_id,id,actor_id,source_label,content_text,content_hash,command_hash) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *', [p.organizationId,c.requestId,p.actorId,c.sourceLabel,c.contentText,contentHash(c.contentText),digest])).rows[0];
      return evidenceOutput(row, p.organizationId);
    }, editors);
  }
  async function getEvidence({ principal, evidenceId } = {}) {
    const p = validateCompanyProfilePrincipal(principal);
    validateCompanyProfilePrincipal({ organizationId: p.organizationId, actorId: evidenceId });
    return work(p, false, async q => { const row = await evidenceRow(q, p, evidenceId); if (!row) fail('NOT_FOUND'); return evidenceOutput(row, p.organizationId); }, editors);
  }
  async function reviewFact({ principal, command } = {}) {
    const p = validateCompanyProfilePrincipal(principal), c = validateCompanyReviewCommand(command), digest = hash({ actorId: p.actorId, command: c });
    return work(p, true, async (q, role) => {
      const previous = (await q('SELECT * FROM company_fact_review WHERE organization_id=$1 AND request_id=$2', [p.organizationId,c.requestId])).rows[0];
      if (previous && previous.command_hash !== digest) fail('IDEMPOTENCY_CONFLICT');
      const selected = previous ? (await q('SELECT * FROM company_profile_revision WHERE organization_id=$1 AND version=$2', [p.organizationId,c.profileVersion])).rows[0] : await latest(q, p);
      const profile = output(selected, p.organizationId).profile;
      if (profile?.version !== c.profileVersion) fail('STALE_VERSION');
      const fact = profile.facts.find(f => f.id === c.factId); if (!fact) fail('NOT_FOUND');
      const rawDocument = fact.evidenceRef ? await evidenceRow(q, p, fact.evidenceRef) : null;
      if (!rawDocument) fail('EVIDENCE_UNAVAILABLE');
      const document = evidenceOutput(rawDocument, p.organizationId);
      if (previous) return currentReviewResult(q, p, reviewOutput(previous, p.organizationId, fact, document));
      const current = (await q('SELECT * FROM company_fact_review WHERE organization_id=$1 AND profile_version=$2 AND fact_id=$3 ORDER BY version DESC LIMIT 1', [p.organizationId,c.profileVersion,c.factId])).rows[0];
      if (current) reviewOutput(current, p.organizationId, fact, document);
      if ((current?.version ?? 0) !== c.expectedVersion) fail('STALE_VERSION');
      if ((c.action === 'APPROVE' && current?.action === 'APPROVE') || (c.action === 'REVOKE' && current?.action !== 'APPROVE')) fail('INVALID_TRANSITION');
      const at = iso((await q('SELECT transaction_timestamp() at')).rows[0]?.at);
      if (c.action === 'APPROVE' && fact.validUntil !== null && fact.validUntil <= at) fail('STALE_SOURCE');
      const row = (await q('INSERT INTO company_fact_review(organization_id,profile_version,fact_id,version,request_id,actor_id,actor_role,action,reason,evidence_id,evidence_hash,command_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *', [p.organizationId,c.profileVersion,c.factId,c.expectedVersion+1,c.requestId,p.actorId,role,c.action,c.reason,document.id,document.contentHash,digest])).rows[0];
      return currentReviewResult(q, p, reviewOutput(row, p.organizationId, fact, document));
    }, reviewers);
  }
  async function reviews({ principal } = {}) {
    const p = validateCompanyProfilePrincipal(principal);
    return work(p, false, async q => readReviews(q, p, output(await latest(q, p), p.organizationId).profile, iso((await q('SELECT transaction_timestamp() at')).rows[0]?.at)));
  }
  // Internal company-side snapshot. No caller-supplied reviews, profile or clock.
  // Tender scope must still be bound in D3's source+company transaction before
  // this can support a recommendation; this method alone is not that gate.
  async function scopedMetrics({ principal, scope } = {}) {
    const p = validateCompanyProfilePrincipal(principal);
    return work(p, false, async q => {
      const profile = output(await latest(q, p), p.organizationId).profile;
      if (!profile) fail('NOT_FOUND');
      const evaluationAt = iso((await q('SELECT transaction_timestamp() at')).rows[0]?.at);
      const reviews = await readReviews(q, p, profile, evaluationAt);
      const metrics = deriveScopedCompanyMetrics({ evaluationAt, profileVersion: profile.version,
        profile: { preferences: profile.preferences, facts: profile.facts }, reviews, scope });
      return { organizationId: p.organizationId, snapshotHash: hash({ organizationId: p.organizationId, profile, reviews, evaluationAt, metricScope: metrics.metricScope }), ...metrics };
    });
  }
  async function listEvidence({principal,afterId=null}={}) {
    const p=validateCompanyProfilePrincipal(principal);
    if(afterId!==null)validateCompanyProfilePrincipal({organizationId:p.organizationId,actorId:afterId});
    return work(p,false,async q=>{
      const rows=(await q('SELECT * FROM company_evidence WHERE organization_id=$1 AND ($2::uuid IS NULL OR id>$2::uuid) ORDER BY id LIMIT 26',[p.organizationId,afterId])).rows;
      const items=rows.slice(0,25).map(row=>{const d=evidenceOutput(row,p.organizationId);return {id:d.id,sourceLabel:d.sourceLabel,registeredAt:d.registeredAt};});
      return {items,nextAfterId:rows.length>25?items.at(-1).id:null};
    },editors);
  }
  return { get, save, registerEvidence, getEvidence, listEvidence, reviewFact, reviews, scopedMetrics,
    ...createCompanyIdentityMethods({work,readEvidence:readCompanyEvidenceReference,identitySecret}) };
}
