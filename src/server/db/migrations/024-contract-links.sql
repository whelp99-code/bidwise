CREATE TABLE contract_link_revision (
 organization_id uuid NOT NULL REFERENCES organization(id) ON DELETE RESTRICT,
 tender_id text NOT NULL REFERENCES tender(id) ON DELETE RESTRICT,
 version integer NOT NULL CHECK(version BETWEEN 1 AND 2147483647),
 actor_id uuid NOT NULL, actor_role text NOT NULL CHECK(actor_role IN ('Reviewer','Admin')),
 request_id uuid NOT NULL,
 command_hash text NOT NULL CHECK(command_hash ~ '^[a-f0-9]{64}$'),
 payload_hash text NOT NULL CHECK(payload_hash ~ '^[a-f0-9]{64}$'),
 source_revision text NOT NULL, contract_id text NOT NULL, contract_revision text NOT NULL,
 win_event_id uuid NOT NULL REFERENCES workflow_event(id) ON DELETE RESTRICT,
 evidence_id uuid NOT NULL, payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(organization_id,tender_id,version), UNIQUE(organization_id,request_id),
 FOREIGN KEY(organization_id,actor_id) REFERENCES workflow_member(organization_id,actor_id) ON DELETE RESTRICT,
 FOREIGN KEY(organization_id,evidence_id) REFERENCES company_evidence(organization_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tender_id,source_revision) REFERENCES tender_revision(entity_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(contract_id,contract_revision) REFERENCES contract_revision(entity_id,id) ON DELETE RESTRICT
);
CREATE FUNCTION contract_link_append_only() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'contract link is append-only'; END; $$;
CREATE TRIGGER contract_link_append_only BEFORE UPDATE OR DELETE ON contract_link_revision FOR EACH ROW EXECUTE FUNCTION contract_link_append_only();
CREATE TRIGGER contract_link_no_truncate BEFORE TRUNCATE ON contract_link_revision FOR EACH STATEMENT EXECUTE FUNCTION contract_link_append_only();
