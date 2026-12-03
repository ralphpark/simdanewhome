BEGIN;
DO $$ BEGIN
  IF current_user <> 'simda_app' THEN RAISE EXCEPTION 'simda_app 필요'; END IF;
END $$;

-- 기존 네 표는 CHECK만 바꾼다. 동시 쓰기와 분리해 반영 전후 건수를 비교한다.
LOCK TABLE public.erp_activity,public.erp_mcp_connections,public.erp_mcp_tokens,public.erp_mcp_write_receipts IN SHARE ROW EXCLUSIVE MODE;
CREATE TEMP TABLE quote_before ON COMMIT DROP AS SELECT
  (SELECT count(*) FROM public.erp_activity) activities,
  (SELECT count(*) FROM public.erp_mcp_connections) connections,
  (SELECT count(*) FROM public.erp_mcp_tokens) tokens,
  (SELECT count(*) FROM public.erp_mcp_write_receipts) receipts;

CREATE SEQUENCE public.erp_quote_number_seq AS bigint;
REVOKE ALL ON SEQUENCE public.erp_quote_number_seq FROM PUBLIC, anon, authenticated;
CREATE TABLE public.erp_quotes (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), quote_no text UNIQUE NOT NULL, opportunity_id uuid NOT NULL REFERENCES public.erp_opportunities(id),
 latest integer NOT NULL DEFAULT 1 CHECK(latest>0), created_by uuid NOT NULL REFERENCES public.erp_staff(id),creation_key uuid NOT NULL,input_hash text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), archived_at timestamptz, UNIQUE(created_by,creation_key)
);
CREATE INDEX erp_quotes_opportunity ON public.erp_quotes(opportunity_id,created_at);
CREATE TABLE public.erp_quote_revisions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), quote_id uuid NOT NULL REFERENCES public.erp_quotes(id), revision integer NOT NULL CHECK(revision>0),
 content_version integer NOT NULL DEFAULT 1 CHECK(content_version>0),client_id uuid NOT NULL REFERENCES public.erp_clients(id),site_id uuid,
 valid_until date NOT NULL,terms jsonb NOT NULL CHECK(jsonb_typeof(terms)='object'),created_at timestamptz NOT NULL DEFAULT now(),frozen_at timestamptz,
 UNIQUE(quote_id,revision),UNIQUE(id,quote_id), FOREIGN KEY(site_id,client_id) REFERENCES public.erp_sites(id,client_id)
);
CREATE UNIQUE INDEX erp_quote_one_draft ON public.erp_quote_revisions(quote_id) WHERE frozen_at IS NULL;
CREATE TABLE public.erp_quote_files (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), revision_id uuid NOT NULL REFERENCES public.erp_quote_revisions(id),
 kind text NOT NULL CHECK(kind IN ('original','signed')),pdf bytea NOT NULL CHECK(octet_length(pdf) BETWEEN 1 AND 4194304),
 sha256_sum bytea GENERATED ALWAYS AS (sha256(pdf)) STORED,signature_box jsonb NOT NULL CHECK(jsonb_typeof(signature_box)='object'),
 created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(revision_id,kind)
);
CREATE FUNCTION public.erp_quote_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN RAISE EXCEPTION '고정된 견적은 수정하거나 삭제할 수 없습니다'; END $$;
CREATE TRIGGER erp_quote_frozen BEFORE UPDATE OR DELETE ON public.erp_quote_revisions
 FOR EACH ROW WHEN (OLD.frozen_at IS NOT NULL) EXECUTE FUNCTION public.erp_quote_immutable();
CREATE TRIGGER erp_quote_original BEFORE UPDATE OR DELETE ON public.erp_quote_files
 FOR EACH ROW EXECUTE FUNCTION public.erp_quote_immutable();
CREATE TRIGGER erp_quote_identity BEFORE UPDATE ON public.erp_quotes
 FOR EACH ROW WHEN (OLD.quote_no IS DISTINCT FROM NEW.quote_no OR OLD.opportunity_id IS DISTINCT FROM NEW.opportunity_id)
 EXECUTE FUNCTION public.erp_quote_immutable();
CREATE TRIGGER erp_quotes_no_truncate BEFORE TRUNCATE ON public.erp_quotes
 FOR EACH STATEMENT EXECUTE FUNCTION public.erp_quote_immutable();
CREATE TRIGGER erp_quote_revisions_no_truncate BEFORE TRUNCATE ON public.erp_quote_revisions
 FOR EACH STATEMENT EXECUTE FUNCTION public.erp_quote_immutable();
CREATE TRIGGER erp_quote_files_no_truncate BEFORE TRUNCATE ON public.erp_quote_files
 FOR EACH STATEMENT EXECUTE FUNCTION public.erp_quote_immutable();
CREATE FUNCTION public.erp_quote_file_requires_frozen() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
 PERFORM 1 FROM public.erp_quote_revisions WHERE id = NEW.revision_id AND frozen_at IS NOT NULL FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION '고정한 견적 판에만 파일을 보관할 수 있습니다'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER erp_quote_file_insert BEFORE INSERT ON public.erp_quote_files
 FOR EACH ROW EXECUTE FUNCTION public.erp_quote_file_requires_frozen();
REVOKE ALL ON FUNCTION public.erp_quote_immutable(), public.erp_quote_file_requires_frozen() FROM PUBLIC,anon,authenticated;
DO $$ DECLARE r text; p text; BEGIN
 IF (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid='public.erp_quote_number_seq'::regclass)<>'simda_app' THEN RAISE EXCEPTION '견적 시퀀스 소유자를 확인해 주세요'; END IF;
 FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
 IF has_function_privilege(r, 'public.erp_quote_immutable()', 'EXECUTE') OR has_function_privilege(r, 'public.erp_quote_file_requires_frozen()', 'EXECUTE') THEN RAISE EXCEPTION '보호 함수 실행 권한을 확인해 주세요'; END IF;
 FOREACH p IN ARRAY ARRAY['USAGE','SELECT','UPDATE'] LOOP
 IF has_sequence_privilege(r,'public.erp_quote_number_seq',p) THEN RAISE EXCEPTION '견적 시퀀스 권한을 확인해 주세요'; END IF; END LOOP; END LOOP;
END $$;
ALTER TABLE public.erp_mcp_connections ADD CONSTRAINT erp_mcp_connections_scopes_quotes
  CHECK (scopes @> ARRAY['erp:read'] AND scopes <@ ARRAY['erp:read','erp:payple:read','erp:request','erp:crm:read','erp:quotes:read']) NOT VALID;
ALTER TABLE public.erp_mcp_connections VALIDATE CONSTRAINT erp_mcp_connections_scopes_quotes;
ALTER TABLE public.erp_mcp_connections DROP CONSTRAINT erp_mcp_connections_scopes_crm;

ALTER TABLE public.erp_mcp_tokens ADD CONSTRAINT erp_mcp_tokens_scopes_quotes
  CHECK (scopes @> ARRAY['erp:read'] AND scopes <@ ARRAY['erp:read','erp:payple:read','erp:request','erp:crm:read','erp:quotes:read']) NOT VALID;
ALTER TABLE public.erp_mcp_tokens VALIDATE CONSTRAINT erp_mcp_tokens_scopes_quotes;
ALTER TABLE public.erp_mcp_tokens DROP CONSTRAINT erp_mcp_tokens_scopes_crm;

ALTER TABLE public.erp_activity ADD CONSTRAINT erp_activity_mcp_quotes CHECK (
    (via IS NULL AND mcp_tool_name IS NULL AND mcp_result_count IS NULL)
    OR (via IS NOT DISTINCT FROM 'mcp' AND staff_id IS NOT NULL
      AND entity_id IS NULL AND note IS NULL AND changes IS NULL AND ip IS NULL
      AND mcp_tool_name IS NOT NULL AND mcp_tool_name IN (
        'initialize','notifications/initialized','server/discover','ping','tools/list','unknown_tool',
        'oauth_consent_granted','oauth_code_exchanged','oauth_reuse_revoked','oauth_staff_connection_revoked',
        'add_note','create_bill_draft','request_bill_approval',
        'find_opportunities','find_tasks','find_quotes','create_quote_draft','create_opportunity','schedule_activity',
        'find_customers','find_sites','find_channels','find_bills','find_deposits',
        'find_receivables','find_receivable_bills','get_today_summary','get_payple_balance')
      AND (mcp_result_count IS NULL OR mcp_result_count >= 0))
  ) NOT VALID;
ALTER TABLE public.erp_activity VALIDATE CONSTRAINT erp_activity_mcp_quotes;
ALTER TABLE public.erp_activity DROP CONSTRAINT erp_activity_mcp_crm;

ALTER TABLE public.erp_mcp_write_receipts ADD CONSTRAINT erp_receipt_tool_quotes
 CHECK(tool_name IN ('create_quote_draft','create_opportunity','schedule_activity','add_note','create_bill_draft','request_bill_approval')) NOT VALID;
ALTER TABLE public.erp_mcp_write_receipts VALIDATE CONSTRAINT erp_receipt_tool_quotes;
ALTER TABLE public.erp_mcp_write_receipts DROP CONSTRAINT erp_receipt_tool_crm;
ALTER TABLE public.erp_quotes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.erp_quotes FROM PUBLIC, anon, authenticated;
ALTER TABLE public.erp_quote_revisions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.erp_quote_revisions FROM PUBLIC, anon, authenticated;
ALTER TABLE public.erp_quote_files ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.erp_quote_files FROM PUBLIC, anon, authenticated;

DO $$ BEGIN
 IF NOT EXISTS (SELECT FROM quote_before WHERE activities=(SELECT count(*) FROM public.erp_activity)
   AND connections=(SELECT count(*) FROM public.erp_mcp_connections) AND tokens=(SELECT count(*) FROM public.erp_mcp_tokens)
   AND receipts=(SELECT count(*) FROM public.erp_mcp_write_receipts))
 THEN RAISE EXCEPTION '기존 행 수가 바뀌었습니다'; END IF;
END $$;
DO $$
DECLARE t regclass; r text; p text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.erp_quotes'::regclass,'public.erp_quote_revisions'::regclass,'public.erp_quote_files'::regclass,'public.erp_activity'::regclass,'public.erp_mcp_connections'::regclass,'public.erp_mcp_tokens'::regclass,'public.erp_mcp_write_receipts'::regclass] LOOP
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
