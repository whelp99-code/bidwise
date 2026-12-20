CREATE TABLE invitation_record (
 organization_id uuid NOT NULL REFERENCES organization(id) ON DELETE RESTRICT,
 id uuid NOT NULL, recipient_hash text NOT NULL CHECK(recipient_hash ~ '^[0-9a-f]{64}$'),
 email_cipher text NOT NULL, token_hash text NOT NULL UNIQUE CHECK(token_hash ~ '^[0-9a-f]{64}$'), token_cipher text NOT NULL,
 role text NOT NULL CHECK(role IN ('Viewer','Analyst','Reviewer','Admin')),
 created_by uuid NOT NULL, issuer_version integer NOT NULL CHECK(issuer_version>=0),
 created_at timestamptz NOT NULL, expires_at timestamptz NOT NULL CHECK(expires_at=created_at+interval '24 hours'),
 revoked_at timestamptz, version integer NOT NULL CHECK(version IN(1,2)),
 CHECK((version=1 AND revoked_at IS NULL) OR (version=2 AND revoked_at>=created_at)),
 PRIMARY KEY(organization_id,id),
 FOREIGN KEY(organization_id,created_by) REFERENCES workflow_member(organization_id,actor_id) ON DELETE RESTRICT
);
CREATE INDEX invitation_recipient_idx ON invitation_record(organization_id,recipient_hash);
CREATE TABLE invitation_event (
 organization_id uuid NOT NULL, invitation_id uuid NOT NULL, version integer NOT NULL,
 actor_id uuid NOT NULL, actor_role text NOT NULL CHECK(actor_role='Admin'),
 request_id uuid NOT NULL, command_hash text NOT NULL CHECK(command_hash ~ '^[0-9a-f]{64}$'), command jsonb NOT NULL CHECK(jsonb_typeof(command)='object'),
 kind text NOT NULL CHECK(kind IN('ISSUE','REVOKE')), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 issuance_hash text,
 CHECK((kind='ISSUE' AND issuance_hash IS NOT NULL AND issuance_hash ~ '^[0-9a-f]{64}$') OR (kind='REVOKE' AND issuance_hash IS NULL)),
 CHECK(version=CASE kind WHEN 'ISSUE' THEN 1 ELSE 2 END),
 PRIMARY KEY(organization_id,invitation_id,version), UNIQUE(organization_id,request_id),
 FOREIGN KEY(organization_id,invitation_id) REFERENCES invitation_record(organization_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(organization_id,actor_id) REFERENCES workflow_member(organization_id,actor_id) ON DELETE RESTRICT
);
CREATE FUNCTION invitation_append_only() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$ BEGIN RAISE EXCEPTION 'invitation history is append-only'; END; $$;
CREATE TRIGGER invitation_event_append_only BEFORE UPDATE OR DELETE ON invitation_event FOR EACH ROW EXECUTE FUNCTION invitation_append_only();
CREATE TRIGGER invitation_event_no_truncate BEFORE TRUNCATE ON invitation_event FOR EACH STATEMENT EXECUTE FUNCTION invitation_append_only();
CREATE TRIGGER invitation_record_no_delete BEFORE DELETE ON invitation_record FOR EACH ROW EXECUTE FUNCTION invitation_append_only();
CREATE TRIGGER invitation_record_no_truncate BEFORE TRUNCATE ON invitation_record FOR EACH STATEMENT EXECUTE FUNCTION invitation_append_only();
CREATE FUNCTION invitation_revoke_only() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF (to_jsonb(OLD)-'revoked_at'-'version') IS DISTINCT FROM (to_jsonb(NEW)-'revoked_at'-'version') OR OLD.version<>1 OR NEW.version<>2 OR NEW.revoked_at IS NULL THEN RAISE EXCEPTION 'only invitation revocation is permitted'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER invitation_revoke_only BEFORE UPDATE ON invitation_record FOR EACH ROW EXECUTE FUNCTION invitation_revoke_only();
