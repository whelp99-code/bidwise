CREATE TABLE award (
  id text PRIMARY KEY, source text NOT NULL, business_type text NOT NULL, natural_key text NOT NULL,
  notice_no text NOT NULL, current_revision_id text NOT NULL, title text, amount numeric(20,2), deadline timestamptz,
  source_as_of timestamptz, collected_at timestamptz, record jsonb NOT NULL, UNIQUE(source, business_type, natural_key)
);
CREATE TABLE award_revision (
  id text PRIMARY KEY, entity_id text NOT NULL REFERENCES award(id) DEFERRABLE INITIALLY DEFERRED,
  source_record_id text NOT NULL REFERENCES source_record(id), payload_hash text NOT NULL, notice_ord text,
  revision_time timestamptz, disposition text NOT NULL CHECK (disposition IN ('CURRENT','OLDER','CONFLICT')),
  record jsonb NOT NULL, UNIQUE(entity_id, payload_hash), UNIQUE(entity_id, id)
);
ALTER TABLE award ADD CONSTRAINT award_current_revision_fk FOREIGN KEY (id, current_revision_id) REFERENCES award_revision(entity_id, id) DEFERRABLE INITIALLY DEFERRED;
CREATE UNIQUE INDEX award_one_current_revision ON award_revision(entity_id) WHERE disposition = 'CURRENT';
CREATE TABLE contract (
  id text PRIMARY KEY, source text NOT NULL, business_type text NOT NULL, natural_key text NOT NULL,
  notice_no text, current_revision_id text NOT NULL, title text, amount numeric(20,2), deadline timestamptz,
  source_as_of timestamptz, collected_at timestamptz, record jsonb NOT NULL, UNIQUE(source, business_type, natural_key)
);
CREATE TABLE contract_revision (
  id text PRIMARY KEY, entity_id text NOT NULL REFERENCES contract(id) DEFERRABLE INITIALLY DEFERRED,
  source_record_id text NOT NULL REFERENCES source_record(id), payload_hash text NOT NULL, notice_ord text,
  revision_time timestamptz, disposition text NOT NULL CHECK (disposition IN ('CURRENT','OLDER','CONFLICT')),
  record jsonb NOT NULL, UNIQUE(entity_id, payload_hash), UNIQUE(entity_id, id)
);
ALTER TABLE contract ADD CONSTRAINT contract_current_revision_fk FOREIGN KEY (id, current_revision_id) REFERENCES contract_revision(entity_id, id) DEFERRABLE INITIALLY DEFERRED;
CREATE UNIQUE INDEX contract_one_current_revision ON contract_revision(entity_id) WHERE disposition = 'CURRENT';
