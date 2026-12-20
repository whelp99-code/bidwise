CREATE TABLE generative_budget (
 organization_id uuid NOT NULL REFERENCES organization(id),
 id uuid NOT NULL,
 actor_id uuid NOT NULL,
 credential_fingerprint text NOT NULL CHECK(credential_fingerprint ~ '^[a-f0-9]{64}$'),
 limit_nano bigint NOT NULL CHECK(limit_nano BETWEEN 1 AND 9007199254740991),
 currency text NOT NULL DEFAULT 'USD_NANO' CHECK(currency='USD_NANO'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(organization_id,id),
 FOREIGN KEY(organization_id,actor_id) REFERENCES workflow_member(organization_id,actor_id)
);
CREATE TABLE generative_approval (
 organization_id uuid NOT NULL,
 id text NOT NULL CHECK(id ~ '^[a-f0-9]{64}$'),
 budget_id uuid NOT NULL,
 actor_id uuid NOT NULL,
 spec jsonb NOT NULL CHECK(jsonb_typeof(spec)='object'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(organization_id,id),
 FOREIGN KEY(organization_id,budget_id) REFERENCES generative_budget(organization_id,id),
 FOREIGN KEY(organization_id,actor_id) REFERENCES workflow_member(organization_id,actor_id)
);
CREATE TABLE generative_revocation (
 organization_id uuid NOT NULL,
 policy_id text NOT NULL,
 actor_id uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(organization_id,policy_id),
 FOREIGN KEY(organization_id,policy_id) REFERENCES generative_approval(organization_id,id),
 FOREIGN KEY(organization_id,actor_id) REFERENCES workflow_member(organization_id,actor_id)
);
CREATE TABLE generative_job (
 organization_id uuid NOT NULL,
 request_id uuid NOT NULL,
 reservation_id uuid NOT NULL UNIQUE,
 policy_id text NOT NULL,
 actor_id uuid NOT NULL,
 binding jsonb NOT NULL CHECK(jsonb_typeof(binding)='object'),
 binding_hash text NOT NULL CHECK(binding_hash ~ '^[a-f0-9]{64}$'),
 reserved_nano bigint NOT NULL CHECK(reserved_nano BETWEEN 1 AND 9007199254740991),
 valid_until timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(organization_id,request_id),
 FOREIGN KEY(organization_id,policy_id) REFERENCES generative_approval(organization_id,id),
 FOREIGN KEY(organization_id,actor_id) REFERENCES workflow_member(organization_id,actor_id)
);
CREATE TABLE generative_settlement (
 organization_id uuid NOT NULL,
 request_id uuid NOT NULL,
 outcome jsonb NOT NULL CHECK(jsonb_typeof(outcome)='object'),
 outcome_hash text NOT NULL CHECK(outcome_hash ~ '^[a-f0-9]{64}$'),
 charged_nano numeric(40,0) CHECK(charged_nano IS NULL OR charged_nano>=0),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(organization_id,request_id),
 FOREIGN KEY(organization_id,request_id) REFERENCES generative_job(organization_id,request_id)
);
CREATE INDEX generative_approval_budget ON generative_approval(organization_id,budget_id);
CREATE INDEX generative_job_policy ON generative_job(organization_id,policy_id);
CREATE FUNCTION generative_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'generative records are append-only'; END; $$;
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['generative_budget','generative_approval','generative_revocation','generative_job','generative_settlement'] LOOP
  EXECUTE format('CREATE TRIGGER generative_no_change BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION generative_append_only()',t);
  EXECUTE format('CREATE TRIGGER generative_no_truncate BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION generative_append_only()',t);
 END LOOP;
END; $$;
