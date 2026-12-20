CREATE TABLE generative_count_policy (
 organization_id uuid NOT NULL REFERENCES organization(id),
 id text NOT NULL CHECK(id ~ '^[a-f0-9]{64}$'),
 actor_id uuid NOT NULL,
 spec jsonb NOT NULL CHECK(jsonb_typeof(spec)='object'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(organization_id,id),
 FOREIGN KEY(organization_id,actor_id) REFERENCES workflow_member(organization_id,actor_id)
);
CREATE TABLE generative_count_revocation (
 organization_id uuid NOT NULL,
 policy_id text NOT NULL,
 actor_id uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(organization_id,policy_id),
 FOREIGN KEY(organization_id,policy_id) REFERENCES generative_count_policy(organization_id,id),
 FOREIGN KEY(organization_id,actor_id) REFERENCES workflow_member(organization_id,actor_id)
);
CREATE TABLE generative_count_operation (
 organization_id uuid NOT NULL,
 request_id uuid NOT NULL,
 operation_id uuid NOT NULL UNIQUE,
 policy_id text NOT NULL,
 actor_id uuid NOT NULL,
 binding jsonb NOT NULL CHECK(jsonb_typeof(binding)='object'),
 binding_hash text NOT NULL CHECK(binding_hash ~ '^[a-f0-9]{64}$'),
 valid_until timestamptz NOT NULL,
 source_valid_until timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(organization_id,request_id),
 FOREIGN KEY(organization_id,policy_id) REFERENCES generative_count_policy(organization_id,id),
 FOREIGN KEY(organization_id,actor_id) REFERENCES workflow_member(organization_id,actor_id)
);
CREATE TABLE generative_count_audit (
 organization_id uuid NOT NULL,
 request_id uuid NOT NULL,
 outcome jsonb NOT NULL CHECK(jsonb_typeof(outcome)='object'),
 outcome_hash text NOT NULL CHECK(outcome_hash ~ '^[a-f0-9]{64}$'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(organization_id,request_id),
 FOREIGN KEY(organization_id,request_id) REFERENCES generative_count_operation(organization_id,request_id)
);
CREATE INDEX generative_count_operation_policy ON generative_count_operation(organization_id,policy_id);
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['generative_count_policy','generative_count_revocation','generative_count_operation','generative_count_audit'] LOOP
  EXECUTE format('CREATE TRIGGER generative_count_no_change BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION generative_append_only()',t);
  EXECUTE format('CREATE TRIGGER generative_count_no_truncate BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION generative_append_only()',t);
 END LOOP;
END; $$;
