-- 운영자가 A 적용 후 simda_app으로 실행한다. 기존 연결과 토큰의 동의 범위는 갱신하지 않는다.
BEGIN;
DO $$ BEGIN
  IF current_user <> 'simda_app' THEN RAISE EXCEPTION 'simda_app 필요'; END IF;
END $$;

ALTER TABLE public.erp_mcp_connections ADD CONSTRAINT erp_mcp_connections_scopes_b
  CHECK (scopes @> ARRAY['erp:read'] AND scopes <@ ARRAY['erp:read','erp:payple:read','erp:request']) NOT VALID;
ALTER TABLE public.erp_mcp_tokens ADD CONSTRAINT erp_mcp_tokens_scopes_b
  CHECK (scopes @> ARRAY['erp:read'] AND scopes <@ ARRAY['erp:read','erp:payple:read','erp:request']) NOT VALID;
ALTER TABLE public.erp_mcp_connections VALIDATE CONSTRAINT erp_mcp_connections_scopes_b;
ALTER TABLE public.erp_mcp_tokens VALIDATE CONSTRAINT erp_mcp_tokens_scopes_b;
ALTER TABLE public.erp_mcp_connections DROP CONSTRAINT erp_mcp_connections_scopes_a;
ALTER TABLE public.erp_mcp_tokens DROP CONSTRAINT erp_mcp_tokens_scopes_a;

-- 웹에서 확정한 작업만 기록한다. 메모 원문은 기존 ERP 활동 메모 경로에 한 번 저장된다.
CREATE TABLE public.erp_mcp_write_receipts (
  staff_id uuid NOT NULL REFERENCES public.erp_staff(id),
  request_key uuid NOT NULL,
  tool_name text NOT NULL CHECK (tool_name IN ('add_note','create_bill_draft','request_bill_approval')),
  input_hmac bytea NOT NULL CHECK (octet_length(input_hmac)=32),
  result_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (staff_id, request_key)
);
ALTER TABLE public.erp_mcp_write_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.erp_mcp_write_receipts FROM PUBLIC, anon, authenticated;
DO $$
DECLARE t regclass; r text; p text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.erp_mcp_connections'::regclass,'public.erp_mcp_tokens'::regclass,'public.erp_mcp_write_receipts'::regclass] LOOP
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
