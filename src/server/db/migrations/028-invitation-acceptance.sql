CREATE TABLE invitation_acceptance (
 organization_id uuid NOT NULL,
 invitation_id uuid NOT NULL,
 recipient_hash text NOT NULL CHECK(recipient_hash ~ '^[0-9a-f]{64}$'),
 accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 user_id uuid NOT NULL,
 request_id uuid NOT NULL,
 PRIMARY KEY(organization_id, invitation_id),
 UNIQUE(organization_id, request_id),
 UNIQUE(organization_id, user_id),
 FOREIGN KEY(organization_id, invitation_id) REFERENCES invitation_record(organization_id, id) ON DELETE RESTRICT,
 FOREIGN KEY(user_id) REFERENCES auth_user(id) ON DELETE RESTRICT
);

CREATE TABLE invitation_acceptance_event (
 organization_id uuid NOT NULL,
 invitation_id uuid NOT NULL,
 version integer NOT NULL CHECK(version=1),
 user_id uuid NOT NULL,
 request_id uuid NOT NULL,
 command_hash text NOT NULL CHECK(command_hash ~ '^[0-9a-f]{64}$'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(organization_id, invitation_id, version),
 UNIQUE(organization_id, request_id),
 FOREIGN KEY(organization_id, invitation_id) REFERENCES invitation_record(organization_id, id) ON DELETE RESTRICT,
 FOREIGN KEY(user_id) REFERENCES auth_user(id) ON DELETE RESTRICT
);

CREATE FUNCTION invitation_acceptance_append_only() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN RAISE EXCEPTION 'invitation acceptance history is append-only'; END; $$;
CREATE TRIGGER invitation_acceptance_append_only BEFORE UPDATE OR DELETE ON invitation_acceptance_event FOR EACH ROW EXECUTE FUNCTION invitation_acceptance_append_only();
CREATE TRIGGER invitation_acceptance_no_truncate BEFORE TRUNCATE ON invitation_acceptance_event FOR EACH STATEMENT EXECUTE FUNCTION invitation_acceptance_append_only();
