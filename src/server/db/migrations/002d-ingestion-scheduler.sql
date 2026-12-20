CREATE TABLE ingestion_scheduler_policy (
  singleton boolean PRIMARY KEY CHECK (singleton),
  day date NOT NULL,
  enabled boolean NOT NULL,
  services jsonb NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE TABLE ingestion_scheduler_operation (
  operation_id text PRIMARY KEY CHECK (operation_id IN ('tender-service','tender-goods','tender-construction','award-service','contract-service')),
  paused_reason text CHECK (paused_reason IN ('PERMANENT_UPSTREAM','DENSE_WINDOW')),
  last_attempt_at timestamptz
);
INSERT INTO ingestion_scheduler_operation(operation_id) VALUES
  ('tender-service'), ('tender-goods'), ('tender-construction'), ('award-service'), ('contract-service');

CREATE TABLE ingestion_tick (
  id uuid PRIMARY KEY,
  mode text NOT NULL CHECK (mode IN ('incremental','reconcile','backfill')),
  status text NOT NULL CHECK (status IN ('RUNNING','SUCCEEDED','PARTIAL','FAILED','INTERRUPTED')),
  requests integer NOT NULL DEFAULT 0 CHECK (requests BETWEEN 0 AND 20),
  started_at timestamptz NOT NULL,
  completed_at timestamptz,
  code text,
  CHECK ((status = 'RUNNING' AND completed_at IS NULL) OR (status <> 'RUNNING' AND completed_at IS NOT NULL))
);
CREATE UNIQUE INDEX ingestion_tick_one_running ON ingestion_tick ((true)) WHERE status = 'RUNNING';

CREATE TABLE ingestion_job (
  id uuid PRIMARY KEY,
  operation_id text NOT NULL REFERENCES ingestion_scheduler_operation(operation_id) ON DELETE NO ACTION,
  mode text NOT NULL CHECK (mode IN ('incremental','reconcile','backfill')),
  window_start text NOT NULL CHECK (window_start ~ '^[0-9]{12}$'),
  window_end text NOT NULL CHECK (window_end ~ '^[0-9]{12}$' AND window_start <= window_end),
  generation text NOT NULL,
  parent_id uuid REFERENCES ingestion_job(id) ON DELETE NO ACTION,
  status text NOT NULL CHECK (status IN ('PENDING','RUNNING','SUCCEEDED','RETRY','PAUSED','SPLIT')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  not_before timestamptz NOT NULL,
  last_attempt_at timestamptz,
  completed_at timestamptz,
  code text,
  UNIQUE(operation_id,mode,window_start,window_end,generation)
);
CREATE INDEX ingestion_job_eligible ON ingestion_job(operation_id,status,window_start,not_before);
