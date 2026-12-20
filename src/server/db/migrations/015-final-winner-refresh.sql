-- Human-requested, context-bound background collection; no workflow decision.
CREATE TABLE final_winner_refresh (
 id uuid PRIMARY KEY,
 sequence bigserial UNIQUE,
 organization_id uuid NOT NULL REFERENCES organization(id) ON DELETE RESTRICT,
 actor_id uuid NOT NULL,
 tender_id text NOT NULL REFERENCES tender(id) ON DELETE RESTRICT,
 request_id uuid NOT NULL,
 command_hash text NOT NULL CHECK(command_hash ~ '^[a-f0-9]{64}$'),
 context_hash text NOT NULL CHECK(context_hash ~ '^[a-f0-9]{64}$'),
 workflow_version integer NOT NULL CHECK(workflow_version>0),
 status text NOT NULL CHECK(status IN('PENDING','RUNNING','SUCCEEDED','FAILED','INTERRUPTED')),
 queued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 started_at timestamptz,
 completed_at timestamptz,
 run_id uuid REFERENCES final_winner_run(id) ON DELETE RESTRICT,
 requests integer NOT NULL DEFAULT 0 CHECK(requests BETWEEN 0 AND 20),
 code text CHECK(code ~ '^[A-Z_]{1,64}$'),
 FOREIGN KEY(organization_id,actor_id) REFERENCES workflow_member(organization_id,actor_id) ON DELETE RESTRICT,
 UNIQUE(organization_id,request_id),
 CHECK((status='PENDING' AND started_at IS NULL AND completed_at IS NULL AND run_id IS NULL AND requests=0 AND code IS NULL)
 OR (status='RUNNING' AND started_at IS NOT NULL AND completed_at IS NULL AND requests=0 AND code IS NULL)
 OR (status='SUCCEEDED' AND started_at IS NOT NULL AND completed_at IS NOT NULL AND run_id IS NOT NULL AND code IS NULL)
 OR (status IN('FAILED','INTERRUPTED') AND started_at IS NOT NULL AND completed_at IS NOT NULL AND code IS NOT NULL)),
 CHECK(started_at IS NULL OR started_at>=queued_at),
 CHECK(completed_at IS NULL OR completed_at>=started_at)
);
CREATE UNIQUE INDEX final_winner_refresh_active ON final_winner_refresh(organization_id,tender_id) WHERE status IN('PENDING','RUNNING');
CREATE INDEX final_winner_refresh_due ON final_winner_refresh(sequence) WHERE status='PENDING';
CREATE INDEX final_winner_refresh_latest ON final_winner_refresh(organization_id,tender_id,sequence DESC);
CREATE FUNCTION final_winner_refresh_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP<>'UPDATE' THEN RAISE EXCEPTION 'refresh history mutation forbidden' USING ERRCODE='55000'; END IF;
 IF (to_jsonb(NEW)-ARRAY['status','started_at','completed_at','run_id','requests','code']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','started_at','completed_at','run_id','requests','code'])
 OR NOT ((OLD.status='PENDING' AND NEW.status='RUNNING' AND NEW.run_id IS NULL)
 OR (OLD.status='RUNNING' AND NEW.status='RUNNING' AND OLD.run_id IS NULL AND NEW.run_id IS NOT NULL AND NEW.started_at=OLD.started_at)
 OR (OLD.status='RUNNING' AND NEW.status IN('SUCCEEDED','FAILED','INTERRUPTED') AND NEW.started_at=OLD.started_at AND NEW.run_id IS NOT DISTINCT FROM OLD.run_id)) THEN
  RAISE EXCEPTION 'refresh history mutation forbidden' USING ERRCODE='55000';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER final_winner_refresh_immutable BEFORE UPDATE OR DELETE ON final_winner_refresh FOR EACH ROW EXECUTE FUNCTION final_winner_refresh_guard();
CREATE TRIGGER final_winner_refresh_no_truncate BEFORE TRUNCATE ON final_winner_refresh FOR EACH STATEMENT EXECUTE FUNCTION company_evidence_append_only();
