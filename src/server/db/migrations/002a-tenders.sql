CREATE TABLE source_fetch (
  id text PRIMARY KEY,
  sequence bigint UNIQUE NOT NULL,
  operation_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('SUCCEEDED','FAILED')),
  started_at timestamptz NOT NULL,
  completed_at timestamptz NOT NULL,
  record jsonb NOT NULL
);
CREATE TABLE source_record (
  id text PRIMARY KEY,
  operation_id text NOT NULL,
  raw jsonb NOT NULL,
  first_observed_at timestamptz NOT NULL,
  last_observed_at timestamptz NOT NULL,
  redaction text NOT NULL CHECK (redaction = 'ALLOWLIST_V1')
);
CREATE TABLE ingestion_checkpoint (operation_id text PRIMARY KEY, window_end text NOT NULL, completed_at timestamptz NOT NULL);
CREATE TABLE ingestion_import (singleton boolean PRIMARY KEY CHECK (singleton), digest text NOT NULL, imported_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE tender (
  id text PRIMARY KEY, source text NOT NULL, business_type text NOT NULL, natural_key text NOT NULL,
  notice_no text NOT NULL, current_revision_id text NOT NULL, title text, amount numeric(20,2), deadline timestamptz,
  source_as_of timestamptz, collected_at timestamptz, record jsonb NOT NULL,
  UNIQUE (source, business_type, natural_key)
);
CREATE TABLE tender_revision (
  id text PRIMARY KEY, entity_id text NOT NULL REFERENCES tender(id) DEFERRABLE INITIALLY DEFERRED,
  source_record_id text NOT NULL REFERENCES source_record(id), payload_hash text NOT NULL, notice_ord text,
  revision_time timestamptz, disposition text NOT NULL CHECK (disposition IN ('CURRENT','OLDER','CONFLICT')),
  record jsonb NOT NULL, UNIQUE(entity_id, payload_hash), UNIQUE(entity_id, id)
);
ALTER TABLE tender ADD CONSTRAINT tender_current_revision_fk FOREIGN KEY (id, current_revision_id) REFERENCES tender_revision(entity_id, id) DEFERRABLE INITIALLY DEFERRED;
CREATE UNIQUE INDEX tender_one_current_revision ON tender_revision(entity_id) WHERE disposition = 'CURRENT';
