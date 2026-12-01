BEGIN;
DO $$ BEGIN
  IF current_user <> 'simda_app' THEN RAISE EXCEPTION 'simda_app 필요'; END IF;
END $$;

CREATE TABLE public.erp_mcp_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  staff_id uuid NOT NULL REFERENCES public.erp_staff(id),
  client_id text NOT NULL,
  consent_hash bytea NOT NULL UNIQUE CHECK (octet_length(consent_hash) = 32),
  resource text NOT NULL CHECK (resource = 'https://simda.kr/api/mcp'),
  scopes text[] NOT NULL CONSTRAINT erp_mcp_connections_scopes_a CHECK (
    scopes @> ARRAY['erp:read'] AND scopes <@ ARRAY['erp:read','erp:payple:read']),
  granted_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL, last_used_at timestamptz, revoked_at timestamptz,
  CHECK (expires_at > granted_at AND expires_at <= granted_at + interval '90 days')
);
CREATE INDEX erp_mcp_connections_staff ON public.erp_mcp_connections(staff_id, granted_at DESC);

CREATE TABLE public.erp_mcp_consent_nonces (
  nonce_hash bytea PRIMARY KEY CHECK (octet_length(nonce_hash)=32),
  expires_at timestamptz NOT NULL DEFAULT (now()+interval '5 minutes')
);

CREATE TABLE public.erp_mcp_codes (
  code_hash bytea PRIMARY KEY CHECK (octet_length(code_hash) = 32),
  connection_id uuid NOT NULL REFERENCES public.erp_mcp_connections(id),
  redirect_uri text NOT NULL,
  s256_challenge text NOT NULL CHECK (s256_challenge ~ '^[A-Za-z0-9_-]{43}$'),
  expires_at timestamptz NOT NULL, used_at timestamptz
);
CREATE TABLE public.erp_mcp_tokens (
  token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
  connection_id uuid NOT NULL REFERENCES public.erp_mcp_connections(id),
  kind text NOT NULL CHECK (kind IN ('access','refresh')),
  resource text NOT NULL CHECK (resource = 'https://simda.kr/api/mcp'),
  scopes text[] NOT NULL CONSTRAINT erp_mcp_tokens_scopes_a CHECK (
    scopes @> ARRAY['erp:read'] AND scopes <@ ARRAY['erp:read','erp:payple:read']),
  issued_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  consumed_at timestamptz, CHECK (expires_at > issued_at),
  CHECK (kind = 'refresh' OR consumed_at IS NULL)
);
CREATE INDEX erp_mcp_tokens_connection ON public.erp_mcp_tokens(connection_id, expires_at);
CREATE UNIQUE INDEX erp_mcp_one_refresh ON public.erp_mcp_tokens(connection_id)
  WHERE kind = 'refresh' AND consumed_at IS NULL;

-- 기존 활동 행에는 새 열 세 개가 모두 NULL이다.
ALTER TABLE public.erp_activity
  ADD COLUMN via text,
  ADD COLUMN mcp_tool_name text,
  ADD COLUMN mcp_result_count integer,
  ADD CONSTRAINT erp_activity_mcp_fields CHECK (
    (via IS NULL AND mcp_tool_name IS NULL AND mcp_result_count IS NULL)
    OR (via IS NOT DISTINCT FROM 'mcp' AND staff_id IS NOT NULL
      AND entity_id IS NULL AND note IS NULL AND changes IS NULL AND ip IS NULL
      AND mcp_tool_name IS NOT NULL AND mcp_tool_name IN (
        'initialize','notifications/initialized','server/discover','ping','tools/list','unknown_tool',
        'oauth_consent_granted','oauth_code_exchanged','oauth_reuse_revoked','oauth_staff_connection_revoked',
        'add_note','create_bill_draft','request_bill_approval',
        'find_customers','find_sites','find_channels','find_bills','find_deposits',
        'find_receivables','find_receivable_bills','get_today_summary','get_payple_balance')
      AND (mcp_result_count IS NULL OR mcp_result_count >= 0))
  ) NOT VALID;
ALTER TABLE public.erp_activity VALIDATE CONSTRAINT erp_activity_mcp_fields;
CREATE INDEX erp_activity_mcp_staff ON public.erp_activity(staff_id, created_at DESC)
  WHERE via = 'mcp';

CREATE TABLE public.erp_mcp_rate_buckets (
  -- 서버 키로 주체 종류와 식별자를 HMAC. IP나 토큰 원문을 넣지 않는다.
  bucket_hash bytea NOT NULL CHECK (octet_length(bucket_hash) = 32),
  window_kind text NOT NULL CHECK (window_kind IN ('minute','day_kst')),
  starts_at timestamptz NOT NULL, hits integer NOT NULL CHECK (hits > 0),
  PRIMARY KEY (bucket_hash, window_kind, starts_at)
);

ALTER TABLE public.erp_mcp_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.erp_mcp_consent_nonces ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.erp_mcp_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.erp_mcp_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.erp_mcp_rate_buckets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.erp_mcp_consent_nonces, public.erp_mcp_connections, public.erp_mcp_codes,
  public.erp_mcp_tokens, public.erp_mcp_rate_buckets
  FROM PUBLIC, anon, authenticated;

-- 직원 접근 변경과 연결 폐기를 같은 트랜잭션에서 처리한다.
CREATE FUNCTION public.erp_mcp_staff_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT NEW.active OR NEW.password_hash IS DISTINCT FROM OLD.password_hash THEN
    UPDATE public.erp_mcp_connections SET revoked_at = now()
      WHERE staff_id = NEW.id AND revoked_at IS NULL;
  ELSIF OLD.role = 'owner' AND NEW.role <> 'owner' THEN
    UPDATE public.erp_mcp_connections SET scopes = array_remove(scopes, 'erp:payple:read')
      WHERE staff_id = NEW.id AND revoked_at IS NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.erp_mcp_staff_changed() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER erp_mcp_staff_changed AFTER UPDATE OF active, password_hash, role ON public.erp_staff
  FOR EACH ROW EXECUTE FUNCTION public.erp_mcp_staff_changed();

CREATE INDEX erp_mcp_buckets_expiry ON public.erp_mcp_rate_buckets(starts_at);
CREATE INDEX erp_mcp_codes_expiry ON public.erp_mcp_codes(expires_at);
DO $$
DECLARE t regclass; r text; p text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.erp_mcp_consent_nonces'::regclass,'public.erp_mcp_connections'::regclass, 'public.erp_mcp_codes'::regclass,
    'public.erp_mcp_tokens'::regclass, 'public.erp_mcp_rate_buckets'::regclass, 'public.erp_activity'::regclass] LOOP
    IF NOT EXISTS (SELECT FROM pg_class WHERE oid=t AND relrowsecurity AND pg_get_userbyid(relowner)='simda_app')
      OR EXISTS (SELECT FROM pg_policy WHERE polrelid=t) THEN RAISE EXCEPTION '소유자·RLS 검사 실패: %', t; END IF;
    FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
      FOREACH p IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','REFERENCES','TRIGGER','TRUNCATE'] LOOP
        IF has_table_privilege(r,t,p) THEN RAISE EXCEPTION '클라이언트 권한 검사 실패: % %',t,r; END IF;
      END LOOP;
      FOREACH p IN ARRAY ARRAY['SELECT','INSERT','UPDATE','REFERENCES'] LOOP
        IF has_any_column_privilege(r,t,p) THEN RAISE EXCEPTION '클라이언트 열 권한 검사 실패: % %',t,r; END IF;
      END LOOP;
    END LOOP;
  END LOOP;
END $$;
COMMIT;
