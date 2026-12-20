CREATE TABLE workflow_member (
  organization_id uuid NOT NULL REFERENCES organization(id) ON DELETE RESTRICT,
  actor_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('Viewer','Analyst','Reviewer','Admin','System')),
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (organization_id, actor_id)
);
CREATE TABLE workflow_record (
  organization_id uuid NOT NULL REFERENCES organization(id) ON DELETE RESTRICT,
  tender_id text NOT NULL REFERENCES tender(id) ON DELETE RESTRICT,
  version integer NOT NULL CHECK (version BETWEEN 1 AND 2147483647),
  state jsonb NOT NULL CHECK (jsonb_typeof(state) = 'object' AND state->>'version' IS NOT NULL AND state->>'version' = version::text),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (organization_id, tender_id)
);
CREATE TABLE workflow_event (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  tender_id text NOT NULL,
  actor_id uuid NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('START_REVIEW','MARK_INTERESTED','HOLD','EXCLUDE','APPROVE_PARTICIPATION','MARK_SUBMITTED','CONFIRM_WIN','CONFIRM_LOSS','SOURCE_CANCELLED','REOPEN','ASSIGN','SET_FAVORITE','ADD_NOTE','DELETE_NOTE','ADD_CHECKLIST','UPDATE_CHECKLIST','DELETE_CHECKLIST')),
  request_id uuid NOT NULL,
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  result jsonb NOT NULL CHECK (jsonb_typeof(result) = 'object'),
  detail jsonb NOT NULL CHECK (jsonb_typeof(detail) = 'object'),
  occurred_at timestamptz NOT NULL,
  UNIQUE (organization_id, tender_id, request_id),
  FOREIGN KEY (organization_id, tender_id) REFERENCES workflow_record(organization_id, tender_id) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, actor_id) REFERENCES workflow_member(organization_id, actor_id) ON DELETE RESTRICT
);
CREATE INDEX workflow_event_tender_order ON workflow_event (organization_id, tender_id, occurred_at DESC, id DESC);
CREATE FUNCTION workflow_event_append_only() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'workflow_event is append-only'; END; $$;
CREATE TRIGGER workflow_event_append_only BEFORE UPDATE OR DELETE ON workflow_event FOR EACH ROW EXECUTE FUNCTION workflow_event_append_only();
