CREATE TABLE saved_filter_revision (
 organization_id uuid NOT NULL REFERENCES organization(id) ON DELETE RESTRICT,
 id uuid NOT NULL, version integer NOT NULL CHECK(version BETWEEN 1 AND 2147483647),
 actor_id uuid NOT NULL, actor_role text NOT NULL CHECK(actor_role IN ('Analyst','Reviewer','Admin')),
 request_id uuid NOT NULL, command_hash text NOT NULL CHECK(command_hash ~ '^[a-f0-9]{64}$'),
 command jsonb NOT NULL CHECK(jsonb_typeof(command)='object' AND command->>'type' IN ('SAVE','DELETE')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(organization_id,id,version), UNIQUE(organization_id,request_id),
 FOREIGN KEY(organization_id,actor_id) REFERENCES workflow_member(organization_id,actor_id) ON DELETE RESTRICT
);
CREATE FUNCTION saved_filter_append_only() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'saved filter history is append-only'; END; $$;
CREATE TRIGGER saved_filter_append_only BEFORE UPDATE OR DELETE ON saved_filter_revision FOR EACH ROW EXECUTE FUNCTION saved_filter_append_only();
CREATE TRIGGER saved_filter_no_truncate BEFORE TRUNCATE ON saved_filter_revision FOR EACH STATEMENT EXECUTE FUNCTION saved_filter_append_only();
