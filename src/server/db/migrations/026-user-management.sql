CREATE TABLE user_management_revision (
 organization_id uuid NOT NULL REFERENCES organization(id) ON DELETE RESTRICT,
 target_id uuid NOT NULL,
 version integer NOT NULL CHECK (version BETWEEN 1 AND 2147483647),
 actor_id uuid NOT NULL,
 actor_role text NOT NULL CHECK (actor_role='Admin'),
 request_id uuid NOT NULL,
 command_hash text NOT NULL CHECK (command_hash ~ '^[0-9a-f]{64}$'),
 command jsonb NOT NULL CHECK (jsonb_typeof(command)='object'),
 before_state jsonb NOT NULL CHECK (jsonb_typeof(before_state)='object'),
 after_state jsonb NOT NULL CHECK (jsonb_typeof(after_state)='object'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(organization_id,target_id,version),
 UNIQUE(organization_id,request_id),
 FOREIGN KEY(organization_id,actor_id) REFERENCES workflow_member(organization_id,actor_id) ON DELETE RESTRICT,
 FOREIGN KEY(organization_id,target_id) REFERENCES workflow_member(organization_id,actor_id) ON DELETE RESTRICT
);
CREATE FUNCTION user_management_append_only() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$ BEGIN RAISE EXCEPTION 'user_management_revision is append-only'; END; $$;
CREATE TRIGGER user_management_append_only BEFORE UPDATE OR DELETE ON user_management_revision FOR EACH ROW EXECUTE FUNCTION user_management_append_only();
CREATE TRIGGER user_management_no_truncate BEFORE TRUNCATE ON user_management_revision FOR EACH STATEMENT EXECUTE FUNCTION user_management_append_only();
