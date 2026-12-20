CREATE TABLE company_identity_revision (
 organization_id uuid NOT NULL REFERENCES organization(id) ON DELETE RESTRICT,
 version integer NOT NULL CHECK (version BETWEEN 1 AND 2147483647),
 actor_id uuid NOT NULL,
 actor_role text NOT NULL CHECK (actor_role IN ('Reviewer','Admin')),
 request_id uuid NOT NULL,
 action text NOT NULL CHECK (action IN ('APPROVE','REVOKE')),
 evidence_id uuid NOT NULL,
 command_hash text NOT NULL CHECK (command_hash ~ '^[0-9a-f]{64}$'),
 payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
 payload jsonb NOT NULL CHECK (jsonb_typeof(payload)='object'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (organization_id,version),
 UNIQUE (organization_id,request_id),
 FOREIGN KEY (organization_id,actor_id) REFERENCES workflow_member(organization_id,actor_id) ON DELETE RESTRICT,
 FOREIGN KEY (organization_id,evidence_id) REFERENCES company_evidence(organization_id,id) ON DELETE RESTRICT
);
CREATE TRIGGER company_identity_append_only BEFORE UPDATE OR DELETE ON company_identity_revision
FOR EACH ROW EXECUTE FUNCTION company_evidence_append_only();
CREATE TRIGGER company_identity_no_truncate BEFORE TRUNCATE ON company_identity_revision
FOR EACH STATEMENT EXECUTE FUNCTION company_evidence_append_only();
