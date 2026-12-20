CREATE TABLE submission_scope_revision (
 organization_id uuid NOT NULL REFERENCES organization(id),
 tender_id text NOT NULL REFERENCES tender(id),
 version integer NOT NULL CHECK(version BETWEEN 1 AND 2147483647),
 actor_id uuid NOT NULL, actor_role text NOT NULL CHECK(actor_role IN ('Reviewer','Admin')),
 request_id uuid NOT NULL,
 command_hash text NOT NULL CHECK(command_hash ~ '^[0-9a-f]{64}$'),
 payload_hash text NOT NULL CHECK(payload_hash ~ '^[0-9a-f]{64}$'),
 payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(organization_id,tender_id,version), UNIQUE(organization_id,request_id),
 FOREIGN KEY(organization_id,actor_id) REFERENCES workflow_member(organization_id,actor_id)
);
CREATE FUNCTION submission_scope_append_only() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'submission scope is append-only'; END; $$;
CREATE TRIGGER submission_scope_append_only BEFORE UPDATE OR DELETE ON submission_scope_revision FOR EACH ROW EXECUTE FUNCTION submission_scope_append_only();
CREATE TRIGGER submission_scope_no_truncate BEFORE TRUNCATE ON submission_scope_revision FOR EACH STATEMENT EXECUTE FUNCTION submission_scope_append_only();
