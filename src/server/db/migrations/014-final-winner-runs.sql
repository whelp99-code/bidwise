-- Private server comparison source. No browser/list/AI exposure.
CREATE TABLE final_winner_run (
 id uuid PRIMARY KEY,
 sequence bigserial UNIQUE,
 organization_id uuid NOT NULL REFERENCES organization(id) ON DELETE RESTRICT,
 actor_id uuid NOT NULL,
 tender_id text NOT NULL,
 revision_id text NOT NULL,
 context_hash text NOT NULL CHECK (context_hash ~ '^[a-f0-9]{64}$'),
 status text NOT NULL CHECK (status IN ('RUNNING','SUCCEEDED','FAILED','INTERRUPTED')),
 started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 completed_at timestamptz,
 requests integer NOT NULL DEFAULT 0 CHECK (requests BETWEEN 0 AND 20),
 code text,
 payload jsonb,
 payload_hash text CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
 FOREIGN KEY (organization_id,actor_id) REFERENCES workflow_member(organization_id,actor_id) ON DELETE RESTRICT,
 FOREIGN KEY (tender_id,revision_id) REFERENCES tender_revision(entity_id,id) ON DELETE RESTRICT,
 CHECK ((status='RUNNING' AND completed_at IS NULL AND code IS NULL AND payload IS NULL AND payload_hash IS NULL)
 OR (status='SUCCEEDED' AND completed_at IS NOT NULL AND code IS NULL AND payload IS NOT NULL AND jsonb_typeof(payload)='object' AND payload_hash IS NOT NULL)
 OR (status IN ('FAILED','INTERRUPTED') AND completed_at IS NOT NULL AND code IS NOT NULL AND payload IS NULL AND payload_hash IS NULL))
);
CREATE INDEX final_winner_latest ON final_winner_run(organization_id,tender_id,sequence DESC);
CREATE FUNCTION final_winner_write_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP <> 'UPDATE' THEN RAISE EXCEPTION 'final winner audit mutation forbidden' USING ERRCODE='55000'; END IF;
 IF OLD.status <> 'RUNNING' OR NEW.id<>OLD.id OR NEW.sequence<>OLD.sequence OR NEW.organization_id<>OLD.organization_id OR NEW.actor_id<>OLD.actor_id OR NEW.tender_id<>OLD.tender_id OR NEW.revision_id<>OLD.revision_id OR NEW.context_hash<>OLD.context_hash OR NEW.started_at<>OLD.started_at OR NEW.requests<OLD.requests THEN
  RAISE EXCEPTION 'final winner audit mutation forbidden' USING ERRCODE='55000';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER final_winner_guard BEFORE UPDATE OR DELETE ON final_winner_run FOR EACH ROW EXECUTE FUNCTION final_winner_write_guard();
CREATE TRIGGER final_winner_no_truncate BEFORE TRUNCATE ON final_winner_run FOR EACH STATEMENT EXECUTE FUNCTION company_evidence_append_only();
