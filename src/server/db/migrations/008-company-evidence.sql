CREATE TABLE company_evidence (
  organization_id uuid NOT NULL REFERENCES organization(id) ON DELETE RESTRICT,
  id uuid NOT NULL,
  actor_id uuid NOT NULL,
  source_label text NOT NULL,
  content_text text NOT NULL CHECK (octet_length(content_text) BETWEEN 1 AND 12000),
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  command_hash text NOT NULL CHECK (command_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id,id),
  FOREIGN KEY (organization_id,actor_id) REFERENCES workflow_member(organization_id,actor_id) ON DELETE RESTRICT
);
CREATE TABLE company_fact_review (
  organization_id uuid NOT NULL,
  profile_version integer NOT NULL,
  fact_id uuid NOT NULL,
  version integer NOT NULL CHECK (version BETWEEN 1 AND 2147483647),
  request_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  actor_role text NOT NULL CHECK (actor_role IN ('Reviewer','Admin')),
  action text NOT NULL CHECK (action IN ('APPROVE','REVOKE')),
  reason text NOT NULL,
  evidence_id uuid NOT NULL,
  evidence_hash text NOT NULL CHECK (evidence_hash ~ '^[0-9a-f]{64}$'),
  command_hash text NOT NULL CHECK (command_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id,profile_version,fact_id,version),
  UNIQUE (organization_id,request_id),
  FOREIGN KEY (organization_id,profile_version) REFERENCES company_profile_revision(organization_id,version) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id,actor_id) REFERENCES workflow_member(organization_id,actor_id) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id,evidence_id) REFERENCES company_evidence(organization_id,id) ON DELETE RESTRICT
);
CREATE FUNCTION company_evidence_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'company evidence and reviews are append-only'; END; $$;
CREATE TRIGGER company_evidence_append_only BEFORE UPDATE OR DELETE ON company_evidence
FOR EACH ROW EXECUTE FUNCTION company_evidence_append_only();
CREATE TRIGGER company_fact_review_append_only BEFORE UPDATE OR DELETE ON company_fact_review
FOR EACH ROW EXECUTE FUNCTION company_evidence_append_only();
CREATE TRIGGER company_evidence_no_truncate BEFORE TRUNCATE ON company_evidence
FOR EACH STATEMENT EXECUTE FUNCTION company_evidence_append_only();
CREATE TRIGGER company_fact_review_no_truncate BEFORE TRUNCATE ON company_fact_review
FOR EACH STATEMENT EXECUTE FUNCTION company_evidence_append_only();
