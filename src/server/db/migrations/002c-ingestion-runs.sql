CREATE TABLE ingestion_run (
  id uuid PRIMARY KEY,
  operation_id text NOT NULL CHECK (operation_id IN ('tender-service','tender-goods','tender-construction','award-service','contract-service')),
  window_start text NOT NULL CHECK (window_start ~ '^[0-9]{12}$'),
  window_end text NOT NULL CHECK (window_end ~ '^[0-9]{12}$'),
  status text NOT NULL CHECK (status IN ('RUNNING','SUCCEEDED','FAILED','INTERRUPTED')),
  started_at timestamptz NOT NULL,
  heartbeat_at timestamptz NOT NULL,
  completed_at timestamptz,
  requests integer NOT NULL DEFAULT 0 CHECK (requests BETWEEN 0 AND 20),
  received bigint NOT NULL DEFAULT 0 CHECK (received >= 0),
  code text,
  CHECK ((status = 'RUNNING' AND completed_at IS NULL) OR (status <> 'RUNNING' AND completed_at IS NOT NULL))
);
CREATE UNIQUE INDEX ingestion_run_one_running_operation ON ingestion_run(operation_id) WHERE status = 'RUNNING';

CREATE TABLE ingestion_run_record (
  run_id uuid NOT NULL REFERENCES ingestion_run(id),
  source_record_id text NOT NULL REFERENCES source_record(id),
  position bigint NOT NULL CHECK (position >= 0),
  PRIMARY KEY (run_id, source_record_id)
);

CREATE TABLE ingestion_daily_usage (
  service text NOT NULL CHECK (service IN ('tender','award','contract')),
  day date NOT NULL,
  used integer NOT NULL CHECK (used >= 0),
  budget_limit integer NOT NULL CHECK (budget_limit BETWEEN 1 AND 1000),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (service, day),
  CHECK (used <= budget_limit)
);
