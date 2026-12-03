BEGIN;
DO $$ BEGIN
  IF current_user <> 'simda_app' THEN RAISE EXCEPTION 'simda_app 필요'; END IF;
END $$;


-- 기존 네 표는 CHECK만 바꾼다. 동시 쓰기와 분리해 반영 전후 건수를 비교한다.
LOCK TABLE public.erp_activity,public.erp_mcp_connections,public.erp_mcp_tokens,public.erp_mcp_write_receipts IN SHARE ROW EXCLUSIVE MODE;
CREATE TEMP TABLE crm_before ON COMMIT DROP AS SELECT
  (SELECT count(*) FROM public.erp_activity) activities,
  (SELECT count(*) FROM public.erp_mcp_connections) connections,
  (SELECT count(*) FROM public.erp_mcp_tokens) tokens,
  (SELECT count(*) FROM public.erp_mcp_write_receipts) receipts;

CREATE TABLE public.erp_opportunities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), title text NOT NULL, source text NOT NULL, source_id text,
  client_id uuid REFERENCES public.erp_clients(id), site_id uuid,
  contact_name text, contact_email text, contact_phone text, assigned_to uuid NOT NULL REFERENCES public.erp_staff(id),
  stage text NOT NULL DEFAULT 'inquiry', expected_won bigint, lost_reason text, version integer NOT NULL DEFAULT 1,
  created_by uuid REFERENCES public.erp_staff(id), creation_key uuid, input_hash text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), archived_at timestamptz,
  CONSTRAINT erp_opportunity_source UNIQUE(source,source_id), CONSTRAINT erp_opportunity_create UNIQUE(created_by,creation_key),
  FOREIGN KEY(site_id,client_id) REFERENCES public.erp_sites(id,client_id),
  CONSTRAINT erp_opportunity_site CHECK(site_id IS NULL OR client_id IS NOT NULL),
  CONSTRAINT erp_opportunity_amount CHECK(expected_won BETWEEN 0 AND 9007199254740991),
  CONSTRAINT erp_opportunity_source_type CHECK(source IN ('booking','b2b','phone','referral','email','other') AND (source IN ('booking','b2b'))=(source_id IS NOT NULL)),
  CONSTRAINT erp_opportunity_stage CHECK(stage IN ('inquiry','consult','sent','signed','lost') AND (stage='lost')=(lost_reason IS NOT NULL) AND version>0)
);
CREATE INDEX erp_opportunity_board ON public.erp_opportunities(stage,assigned_to,updated_at,id) WHERE archived_at IS NULL;
CREATE TABLE public.erp_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), entity text NOT NULL, entity_id uuid NOT NULL,
  assigned_to uuid NOT NULL REFERENCES public.erp_staff(id), due_on date NOT NULL, body text NOT NULL, event_key text UNIQUE, version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), archived_at timestamptz,
  completed_at timestamptz, completed_by uuid REFERENCES public.erp_staff(id), created_by uuid NOT NULL REFERENCES public.erp_staff(id),
  creation_key uuid NOT NULL, input_hash text NOT NULL, CONSTRAINT erp_task_create UNIQUE(created_by,creation_key),
  CONSTRAINT erp_task_complete CHECK((completed_at IS NULL)=(completed_by IS NULL) AND version>0 AND entity IN ('opportunity','client','site'))
);
CREATE INDEX erp_tasks_today ON public.erp_tasks(assigned_to,due_on,id) WHERE completed_at IS NULL AND archived_at IS NULL;
CREATE INDEX erp_task_target ON public.erp_tasks(entity,entity_id,due_on);
CREATE TABLE public.erp_crm_intake (id integer PRIMARY KEY CONSTRAINT erp_crm_intake_one CHECK(id=1), active_from timestamptz NOT NULL DEFAULT now());
INSERT INTO public.erp_crm_intake(id) VALUES(1);

ALTER TABLE public.erp_mcp_connections ADD CONSTRAINT erp_mcp_connections_scopes_crm
  CHECK (scopes @> ARRAY['erp:read'] AND scopes <@ ARRAY['erp:read','erp:payple:read','erp:request','erp:crm:read']) NOT VALID;
ALTER TABLE public.erp_mcp_connections VALIDATE CONSTRAINT erp_mcp_connections_scopes_crm;
ALTER TABLE public.erp_mcp_connections DROP CONSTRAINT erp_mcp_connections_scopes_b;

ALTER TABLE public.erp_mcp_tokens ADD CONSTRAINT erp_mcp_tokens_scopes_crm
  CHECK (scopes @> ARRAY['erp:read'] AND scopes <@ ARRAY['erp:read','erp:payple:read','erp:request','erp:crm:read']) NOT VALID;
ALTER TABLE public.erp_mcp_tokens VALIDATE CONSTRAINT erp_mcp_tokens_scopes_crm;
ALTER TABLE public.erp_mcp_tokens DROP CONSTRAINT erp_mcp_tokens_scopes_b;

ALTER TABLE public.erp_activity ADD CONSTRAINT erp_activity_mcp_crm CHECK (
    (via IS NULL AND mcp_tool_name IS NULL AND mcp_result_count IS NULL)
    OR (via IS NOT DISTINCT FROM 'mcp' AND staff_id IS NOT NULL
      AND entity_id IS NULL AND note IS NULL AND changes IS NULL AND ip IS NULL
      AND mcp_tool_name IS NOT NULL AND mcp_tool_name IN (
        'initialize','notifications/initialized','server/discover','ping','tools/list','unknown_tool',
        'oauth_consent_granted','oauth_code_exchanged','oauth_reuse_revoked','oauth_staff_connection_revoked',
        'add_note','create_bill_draft','request_bill_approval',
        'find_opportunities','find_tasks','create_opportunity','schedule_activity',
        'find_customers','find_sites','find_channels','find_bills','find_deposits',
        'find_receivables','find_receivable_bills','get_today_summary','get_payple_balance')
      AND (mcp_result_count IS NULL OR mcp_result_count >= 0))
  ) NOT VALID;
ALTER TABLE public.erp_activity VALIDATE CONSTRAINT erp_activity_mcp_crm;
ALTER TABLE public.erp_activity DROP CONSTRAINT erp_activity_mcp_fields;

ALTER TABLE public.erp_mcp_write_receipts ADD CONSTRAINT erp_receipt_tool_crm
 CHECK(tool_name IN ('create_opportunity','schedule_activity','add_note','create_bill_draft','request_bill_approval')) NOT VALID;
ALTER TABLE public.erp_mcp_write_receipts VALIDATE CONSTRAINT erp_receipt_tool_crm;
ALTER TABLE public.erp_mcp_write_receipts DROP CONSTRAINT erp_mcp_write_receipts_tool_name_check;
ALTER TABLE public.erp_opportunities ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.erp_opportunities FROM PUBLIC, anon, authenticated;
ALTER TABLE public.erp_tasks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.erp_tasks FROM PUBLIC, anon, authenticated;
ALTER TABLE public.erp_crm_intake ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.erp_crm_intake FROM PUBLIC, anon, authenticated;

DO $$ BEGIN
 IF NOT EXISTS (SELECT FROM crm_before WHERE activities=(SELECT count(*) FROM public.erp_activity)
   AND connections=(SELECT count(*) FROM public.erp_mcp_connections) AND tokens=(SELECT count(*) FROM public.erp_mcp_tokens)
   AND receipts=(SELECT count(*) FROM public.erp_mcp_write_receipts))
 THEN RAISE EXCEPTION '기존 행 수가 바뀌었습니다'; END IF;
END $$;
DO $$
DECLARE t regclass; r text; p text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.erp_opportunities'::regclass,'public.erp_tasks'::regclass,'public.erp_crm_intake'::regclass,'public.erp_activity'::regclass,'public.erp_mcp_connections'::regclass,'public.erp_mcp_tokens'::regclass,'public.erp_mcp_write_receipts'::regclass] LOOP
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
