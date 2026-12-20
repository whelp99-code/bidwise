-- Contains private, minimized review drafts and quoted evidence, not full inputs.
-- No approval/publication is conferred by persistence. Retention/erasure remains
-- a separately authorized operational policy (do not silently delete audit data).
CREATE TABLE generative_result (
 organization_id uuid NOT NULL,
 request_id uuid NOT NULL,
 actor_id uuid NOT NULL,
 tender_id text NOT NULL REFERENCES tender(id),
 result jsonb NOT NULL CHECK(jsonb_typeof(result)='object'),
 result_hash text NOT NULL CHECK(result_hash ~ '^[a-f0-9]{64}$'),
 evidence jsonb NOT NULL CHECK(jsonb_typeof(evidence)='object'),
 evidence_hash text NOT NULL CHECK(evidence_hash ~ '^[a-f0-9]{64}$'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(organization_id,request_id),
 FOREIGN KEY(organization_id,request_id) REFERENCES generative_settlement(organization_id,request_id),
 FOREIGN KEY(organization_id,actor_id) REFERENCES workflow_member(organization_id,actor_id)
);
CREATE INDEX generative_result_tender ON generative_result(organization_id,tender_id,created_at,request_id);
CREATE TRIGGER generative_no_change BEFORE UPDATE OR DELETE ON generative_result FOR EACH ROW EXECUTE FUNCTION generative_append_only();
CREATE TRIGGER generative_no_truncate BEFORE TRUNCATE ON generative_result FOR EACH STATEMENT EXECUTE FUNCTION generative_append_only();
