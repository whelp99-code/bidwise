CREATE TABLE tender_condition_revision (
  organization_id uuid NOT NULL REFERENCES organization(id) ON DELETE RESTRICT,
  tender_id text NOT NULL,
  version integer NOT NULL CHECK(version BETWEEN 1 AND 2147483647),
  source_revision text NOT NULL,
  actor_id uuid NOT NULL,
  actor_role text NOT NULL CHECK(actor_role IN ('Analyst','Reviewer','Admin')),
  request_id uuid NOT NULL,
  command_hash text NOT NULL CHECK(command_hash ~ '^[0-9a-f]{64}$'),
  payload_hash text NOT NULL CHECK(payload_hash ~ '^[0-9a-f]{64}$'),
  payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(organization_id,tender_id,version),
  UNIQUE(organization_id,request_id),
  FOREIGN KEY(organization_id,actor_id) REFERENCES workflow_member(organization_id,actor_id) ON DELETE RESTRICT,
  FOREIGN KEY(tender_id,source_revision) REFERENCES tender_revision(entity_id,id) ON DELETE RESTRICT
);
CREATE FUNCTION tender_conditions_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'tender conditions are append-only'; END; $$;
CREATE TRIGGER tender_conditions_append_only BEFORE UPDATE OR DELETE ON tender_condition_revision
FOR EACH ROW EXECUTE FUNCTION tender_conditions_append_only();
CREATE TRIGGER tender_conditions_no_truncate BEFORE TRUNCATE ON tender_condition_revision
FOR EACH STATEMENT EXECUTE FUNCTION tender_conditions_append_only();
