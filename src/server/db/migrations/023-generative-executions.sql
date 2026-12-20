CREATE TABLE generative_execution (
 organization_id uuid NOT NULL,
 request_id uuid NOT NULL,
 count_request_id uuid NOT NULL,
 evidence jsonb NOT NULL CHECK(jsonb_typeof(evidence)='object'),
 evidence_hash text NOT NULL CHECK(evidence_hash ~ '^[a-f0-9]{64}$'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(organization_id,request_id),
 FOREIGN KEY(organization_id,request_id) REFERENCES generative_job(organization_id,request_id),
 FOREIGN KEY(organization_id,count_request_id) REFERENCES generative_count_operation(organization_id,request_id)
);
CREATE TRIGGER generative_no_change BEFORE UPDATE OR DELETE ON generative_execution FOR EACH ROW EXECUTE FUNCTION generative_append_only();
CREATE TRIGGER generative_no_truncate BEFORE TRUNCATE ON generative_execution FOR EACH STATEMENT EXECUTE FUNCTION generative_append_only();
