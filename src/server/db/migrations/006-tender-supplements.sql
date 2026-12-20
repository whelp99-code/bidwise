CREATE TABLE tender_supplement_snapshot (
  id text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{64}$'),
  tender_id text NOT NULL, revision_id text NOT NULL, kind text NOT NULL CHECK (kind IN ('regions','licenses')),
  payload jsonb NOT NULL, created_at timestamptz NOT NULL,
  FOREIGN KEY (tender_id,revision_id) REFERENCES tender_revision(entity_id,id) ON DELETE NO ACTION,
  UNIQUE (tender_id,revision_id,kind,id)
);
CREATE OR REPLACE FUNCTION reject_tender_supplement_mutation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'tender supplement snapshots are immutable' USING ERRCODE='55000'; END $$;
CREATE TRIGGER tender_supplement_immutable BEFORE UPDATE OR DELETE ON tender_supplement_snapshot FOR EACH ROW EXECUTE FUNCTION reject_tender_supplement_mutation();
CREATE TABLE tender_supplement_run (
  id uuid PRIMARY KEY, sequence bigserial UNIQUE, tender_id text NOT NULL, revision_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('regions','licenses')), status text NOT NULL CHECK (status IN ('RUNNING','SUCCEEDED','FAILED','INTERRUPTED')),
  started_at timestamptz NOT NULL, completed_at timestamptz, requests integer NOT NULL DEFAULT 0 CHECK (requests BETWEEN 0 AND 20), code text, snapshot_id text,
  FOREIGN KEY (tender_id,revision_id) REFERENCES tender_revision(entity_id,id) ON DELETE NO ACTION,
  FOREIGN KEY (tender_id,revision_id,kind,snapshot_id) REFERENCES tender_supplement_snapshot(tender_id,revision_id,kind,id),
  CHECK ((status='RUNNING' AND completed_at IS NULL AND code IS NULL AND snapshot_id IS NULL) OR (status='SUCCEEDED' AND completed_at IS NOT NULL AND code IS NULL AND snapshot_id IS NOT NULL) OR (status IN ('FAILED','INTERRUPTED') AND completed_at IS NOT NULL AND code IS NOT NULL AND snapshot_id IS NULL))
);
CREATE INDEX tender_supplement_run_latest ON tender_supplement_run(tender_id,revision_id,kind,sequence DESC);
