CREATE TABLE auth_user (
  "id" uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL PRIMARY KEY,
  "name" text NOT NULL, "email" text NOT NULL UNIQUE, "emailVerified" boolean NOT NULL,
  "image" text, "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updatedAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL, "twoFactorEnabled" boolean
);
CREATE TABLE auth_session (
  "id" uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL PRIMARY KEY, "expiresAt" timestamptz NOT NULL,
  "token" text NOT NULL UNIQUE, "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updatedAt" timestamptz NOT NULL, "ipAddress" text, "userAgent" text,
  "userId" uuid NOT NULL REFERENCES auth_user("id") ON DELETE CASCADE,
  "mfaVerified" boolean NOT NULL DEFAULT false
);
CREATE TABLE auth_account (
  "id" uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL PRIMARY KEY, "accountId" text NOT NULL,
  "providerId" text NOT NULL, "userId" uuid NOT NULL REFERENCES auth_user("id") ON DELETE CASCADE,
  "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" timestamptz,
  "refreshTokenExpiresAt" timestamptz, "scope" text, "password" text,
  "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL, "updatedAt" timestamptz NOT NULL
);
CREATE TABLE auth_verification (
  "id" uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL PRIMARY KEY, "identifier" text NOT NULL,
  "value" text NOT NULL, "expiresAt" timestamptz NOT NULL,
  "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL, "updatedAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL
);
CREATE TABLE auth_two_factor (
  "id" uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL PRIMARY KEY, "secret" text NOT NULL,
  "backupCodes" text NOT NULL, "userId" uuid NOT NULL REFERENCES auth_user("id") ON DELETE CASCADE,
  "verified" boolean, "failedVerificationCount" integer, "lockedUntil" timestamptz
);
CREATE TABLE auth_rate_limit (
  "id" uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL PRIMARY KEY, "key" text NOT NULL UNIQUE,
  "count" integer NOT NULL, "lastRequest" bigint NOT NULL
);
CREATE INDEX auth_session_userId_idx ON auth_session ("userId");
CREATE INDEX auth_account_userId_idx ON auth_account ("userId");
CREATE INDEX auth_verification_identifier_idx ON auth_verification ("identifier");
CREATE INDEX auth_two_factor_secret_idx ON auth_two_factor ("secret");
CREATE INDEX auth_two_factor_userId_idx ON auth_two_factor ("userId");
CREATE FUNCTION public.auth_revoke_mfa_sessions() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF OLD."twoFactorEnabled" IS DISTINCT FROM NEW."twoFactorEnabled" THEN
    DELETE FROM public.auth_session WHERE "userId" = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER auth_revoke_mfa_sessions BEFORE UPDATE OF "twoFactorEnabled" ON public.auth_user FOR EACH ROW EXECUTE FUNCTION public.auth_revoke_mfa_sessions();
