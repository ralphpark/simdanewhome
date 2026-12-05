BEGIN;
DO $$ BEGIN IF current_user<>'simda_app' THEN RAISE EXCEPTION 'simda_app 연결 필요'; END IF; END $$;
LOCK TABLE public.erp_contracts,public.erp_activity,public.erp_mcp_connections,public.erp_mcp_tokens,public.erp_mcp_write_receipts IN SHARE ROW EXCLUSIVE MODE;
CREATE TEMP TABLE visit_before (tbl text, fingerprint bytea) ON COMMIT DROP;
INSERT INTO visit_before SELECT 'erp_contracts',sha256(convert_to(to_jsonb(r)::text,'UTF8')) FROM public.erp_contracts r;
INSERT INTO visit_before SELECT 'erp_activity',sha256(convert_to(to_jsonb(r)::text,'UTF8')) FROM public.erp_activity r;
INSERT INTO visit_before SELECT 'erp_mcp_connections',sha256(convert_to(to_jsonb(r)::text,'UTF8')) FROM public.erp_mcp_connections r;
INSERT INTO visit_before SELECT 'erp_mcp_tokens',sha256(convert_to(to_jsonb(r)::text,'UTF8')) FROM public.erp_mcp_tokens r;
INSERT INTO visit_before SELECT 'erp_mcp_write_receipts',sha256(convert_to(to_jsonb(r)::text,'UTF8')) FROM public.erp_mcp_write_receipts r;
ALTER TABLE public.erp_contracts ADD CONSTRAINT erp_visit_contract_client_pair UNIQUE(id,client_id);
CREATE TABLE public.erp_site_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), site_id uuid NOT NULL REFERENCES public.erp_sites(id),
  kind text NOT NULL CONSTRAINT erp_site_assets_kind_check CHECK(kind IN ('plant','pot','equipment')), name text NOT NULL CONSTRAINT erp_site_assets_name_check CHECK(btrim(name)<>''),
  quantity integer NOT NULL CONSTRAINT erp_site_assets_quantity_check CHECK(quantity>=0), location text, installed_on date,
  state text NOT NULL CONSTRAINT erp_site_assets_state_check CHECK(state IN ('normal','watch','replace','retired')),
  creation_key uuid NOT NULL UNIQUE,input_hash text NOT NULL,created_by uuid NOT NULL REFERENCES public.erp_staff(id),
  version integer NOT NULL DEFAULT 1 CONSTRAINT erp_site_assets_version_check CHECK(version>0), archived_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT erp_site_assets_in_use_check CHECK(state='retired' OR quantity>0), UNIQUE(id,site_id)
);
CREATE TABLE public.erp_visits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), client_id uuid NOT NULL, site_id uuid NOT NULL,
  contract_id uuid, site_confirmed_by uuid REFERENCES public.erp_staff(id), site_confirm_reason text,
  assigned_to uuid NOT NULL REFERENCES public.erp_staff(id), purpose text,
  creation_key uuid NOT NULL UNIQUE, input_hash text NOT NULL, created_by uuid REFERENCES public.erp_staff(id),
  due_on date, starts_at time, ends_at time, state text NOT NULL DEFAULT 'scheduled'
    CONSTRAINT erp_visits_state_check CHECK(state IN ('scheduled','done','cancelled','missed','postponed')),
  reason text, actual_on date, completed_at timestamptz, completed_by uuid REFERENCES public.erp_staff(id),
  follows_visit_id uuid REFERENCES public.erp_visits(id), manual_override boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1 CONSTRAINT erp_visits_version_check CHECK(version>0), archived_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(site_id,client_id) REFERENCES public.erp_sites(id,client_id),
  FOREIGN KEY(contract_id,client_id) REFERENCES public.erp_contracts(id,client_id),
  CONSTRAINT erp_visits_site_proof_check CHECK(num_nonnulls(site_confirmed_by,site_confirm_reason) IN (0,2)),
  CONSTRAINT erp_visits_due_check CHECK(due_on IS NOT NULL OR state IN ('postponed','cancelled')),
  CONSTRAINT erp_visits_slot_check CHECK(num_nonnulls(starts_at,ends_at)=0 OR
        (num_nonnulls(starts_at,ends_at)=2 AND due_on IS NOT NULL AND starts_at<ends_at)),
  CONSTRAINT erp_visits_reason_check CHECK(state NOT IN ('cancelled','missed','postponed') OR nullif(btrim(reason),'') IS NOT NULL),
  CONSTRAINT erp_visits_completed_check CHECK((state='done' AND num_nonnulls(actual_on,completed_at,completed_by)=3) OR
        (state<>'done' AND num_nonnulls(actual_on,completed_at,completed_by)=0)), UNIQUE(id,site_id)
);
CREATE INDEX erp_visits_today ON public.erp_visits(assigned_to,due_on,starts_at,id) WHERE archived_at IS NULL;
CREATE INDEX erp_visits_calendar ON public.erp_visits(due_on,site_id) WHERE archived_at IS NULL;
CREATE TABLE public.erp_visit_reason_history (
 visit_id uuid NOT NULL REFERENCES public.erp_visits(id), version integer NOT NULL CHECK(version>0),
  kind text NOT NULL CHECK(kind IN ('overlap','postponed','cancelled','missed','keep','separate')),
 staff_id uuid NOT NULL REFERENCES public.erp_staff(id), reason text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(visit_id,version,kind)
);
CREATE TABLE public.erp_asset_replacements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), site_id uuid NOT NULL, old_id uuid NOT NULL, new_id uuid NOT NULL,
  old_name text NOT NULL, new_name text NOT NULL, old_location text, created_at timestamptz NOT NULL DEFAULT now(),
  visit_id uuid, worked_on date NOT NULL, quantity integer NOT NULL CONSTRAINT erp_asset_replacements_quantity_check CHECK(quantity>0), reason text NOT NULL,
  staff_id uuid NOT NULL REFERENCES public.erp_staff(id), creation_key uuid NOT NULL UNIQUE,input_hash text NOT NULL,
  CONSTRAINT erp_asset_replacements_different_check CHECK(old_id<>new_id), FOREIGN KEY(old_id,site_id) REFERENCES public.erp_site_assets(id,site_id),
  FOREIGN KEY(new_id,site_id) REFERENCES public.erp_site_assets(id,site_id),
  FOREIGN KEY(visit_id,site_id) REFERENCES public.erp_visits(id,site_id)
);
CREATE TABLE public.erp_visit_reminders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), staff_id uuid NOT NULL REFERENCES public.erp_staff(id),
  visit_on date NOT NULL, state text NOT NULL CONSTRAINT erp_visit_reminders_state_check CHECK(state IN ('pending','claimed','sending','sent','off','review','missed')),
  claimed_at timestamptz, attempts integer NOT NULL DEFAULT 0, result_at timestamptz, UNIQUE(staff_id,visit_on)
);

CREATE INDEX erp_assets_site ON public.erp_site_assets(site_id,state);
CREATE INDEX erp_reminder_due ON public.erp_visit_reminders(visit_on,state);
CREATE FUNCTION public.erp_visit_contract_check() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
DECLARE c public.erp_contracts%ROWTYPE;
BEGIN
 IF NEW.contract_id IS NOT NULL THEN
   SELECT * INTO STRICT c FROM public.erp_contracts WHERE id=NEW.contract_id FOR SHARE;
   IF c.site_id IS NOT NULL AND c.site_id IS DISTINCT FROM NEW.site_id THEN RAISE EXCEPTION '계약 현장 불일치'; END IF;
   IF c.site_id IS NULL THEN
     IF c.service_kind<>'once' OR NULLIF(btrim(NEW.site_confirm_reason),'') IS NULL
        OR NEW.site_confirmed_by IS DISTINCT FROM NEW.created_by THEN RAISE EXCEPTION '단건 현장 확인 필요'; END IF;
     PERFORM 1 FROM public.erp_staff WHERE id=NEW.site_confirmed_by AND role='owner' AND active AND archived_at IS NULL FOR SHARE;
     IF NOT FOUND THEN RAISE EXCEPTION '활성 대표 확인 필요'; END IF;
   ELSIF NEW.site_confirmed_by IS NOT NULL THEN RAISE EXCEPTION '불필요한 현장 확인'; END IF;
 ELSIF NEW.site_confirmed_by IS NOT NULL THEN RAISE EXCEPTION '계약 없음'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER visit_site_check BEFORE INSERT OR UPDATE OF contract_id,client_id,site_id,site_confirm_reason,site_confirmed_by ON public.erp_visits
 FOR EACH ROW EXECUTE FUNCTION public.erp_visit_contract_check();
REVOKE ALL ON FUNCTION public.erp_visit_contract_check() FROM PUBLIC,anon,authenticated;
CREATE FUNCTION public.erp_field_record_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
BEGIN RAISE EXCEPTION '보관 중인 기록과 식별 정보는 변경하거나 삭제할 수 없습니다.'; END $$;
REVOKE ALL ON FUNCTION public.erp_field_record_immutable() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER asset_identity BEFORE UPDATE ON public.erp_site_assets FOR EACH ROW WHEN
 (ROW(OLD.site_id,OLD.creation_key,OLD.created_by) IS DISTINCT FROM ROW(NEW.site_id,NEW.creation_key,NEW.created_by))
 EXECUTE FUNCTION public.erp_field_record_immutable();
CREATE TRIGGER visit_reason_identity BEFORE UPDATE ON public.erp_visit_reason_history FOR EACH ROW EXECUTE FUNCTION public.erp_field_record_immutable();
CREATE TRIGGER visit_identity BEFORE UPDATE ON public.erp_visits FOR EACH ROW WHEN
 (ROW(OLD.contract_id,OLD.client_id,OLD.site_id,OLD.site_confirmed_by,OLD.site_confirm_reason,OLD.created_by,OLD.creation_key,OLD.input_hash)
 IS DISTINCT FROM ROW(NEW.contract_id,NEW.client_id,NEW.site_id,NEW.site_confirmed_by,NEW.site_confirm_reason,NEW.created_by,NEW.creation_key,NEW.input_hash))
 EXECUTE FUNCTION public.erp_field_record_immutable();
CREATE TRIGGER replacement_identity BEFORE UPDATE ON public.erp_asset_replacements FOR EACH ROW EXECUTE FUNCTION public.erp_field_record_immutable();
ALTER TABLE public.erp_mcp_connections ADD CONSTRAINT erp_mcp_connections_scopes_visits
  CHECK (scopes @> ARRAY['erp:read'] AND scopes <@ ARRAY['erp:read','erp:payple:read','erp:request','erp:crm:read','erp:quotes:read','erp:subscriptions:read','erp:visits:read']) NOT VALID;
ALTER TABLE public.erp_mcp_connections VALIDATE CONSTRAINT erp_mcp_connections_scopes_visits;
ALTER TABLE public.erp_mcp_connections DROP CONSTRAINT erp_mcp_connections_scopes_subscriptions;

ALTER TABLE public.erp_mcp_tokens ADD CONSTRAINT erp_mcp_tokens_scopes_visits
  CHECK (scopes @> ARRAY['erp:read'] AND scopes <@ ARRAY['erp:read','erp:payple:read','erp:request','erp:crm:read','erp:quotes:read','erp:subscriptions:read','erp:visits:read']) NOT VALID;
ALTER TABLE public.erp_mcp_tokens VALIDATE CONSTRAINT erp_mcp_tokens_scopes_visits;
ALTER TABLE public.erp_mcp_tokens DROP CONSTRAINT erp_mcp_tokens_scopes_subscriptions;

-- 기존 종류에는 영향을 주지 않고 신규 방문·대상 활동의 주체/원본을 확인한다.
ALTER TABLE public.erp_activity ADD CONSTRAINT erp_activity_field_work CHECK (
 entity NOT IN ('visit','site_asset') OR (staff_id IS NOT NULL AND (action='read' OR entity_id IS NOT NULL AND action IN ('create','update')))
) NOT VALID;
ALTER TABLE public.erp_activity VALIDATE CONSTRAINT erp_activity_field_work;
ALTER TABLE public.erp_activity ADD CONSTRAINT erp_activity_mcp_visits CHECK (
    (via IS NULL AND mcp_tool_name IS NULL AND mcp_result_count IS NULL)
    OR (via IS NOT DISTINCT FROM 'mcp' AND staff_id IS NOT NULL
      AND entity_id IS NULL AND note IS NULL AND changes IS NULL AND ip IS NULL
      AND mcp_tool_name IS NOT NULL AND mcp_tool_name IN (
        'initialize','notifications/initialized','server/discover','ping','tools/list','unknown_tool',
        'oauth_consent_granted','oauth_code_exchanged','oauth_reuse_revoked','oauth_staff_connection_revoked',
        'add_note','create_bill_draft','request_bill_approval',
        'find_opportunities','find_tasks','find_quotes','find_subscriptions','find_visits','create_visit','create_quote_draft','create_opportunity','schedule_activity',
        'find_customers','find_sites','find_channels','find_bills','find_deposits',
        'find_receivables','find_receivable_bills','get_today_summary','get_payple_balance')
      AND (mcp_result_count IS NULL OR mcp_result_count >= 0))
  ) NOT VALID;
ALTER TABLE public.erp_activity VALIDATE CONSTRAINT erp_activity_mcp_visits;
ALTER TABLE public.erp_activity DROP CONSTRAINT erp_activity_mcp_subscriptions;


ALTER TABLE public.erp_mcp_write_receipts ADD CONSTRAINT erp_receipt_tool_visits CHECK(tool_name IN
 ('create_visit','create_quote_draft','create_opportunity','schedule_activity','add_note','create_bill_draft','request_bill_approval')) NOT VALID;
ALTER TABLE public.erp_mcp_write_receipts VALIDATE CONSTRAINT erp_receipt_tool_visits;
ALTER TABLE public.erp_mcp_write_receipts DROP CONSTRAINT erp_receipt_tool_quotes;

CREATE TEMP TABLE visit_after (LIKE visit_before) ON COMMIT DROP;
INSERT INTO visit_after SELECT 'erp_contracts',sha256(convert_to(to_jsonb(r)::text,'UTF8')) FROM public.erp_contracts r;
INSERT INTO visit_after SELECT 'erp_activity',sha256(convert_to(to_jsonb(r)::text,'UTF8')) FROM public.erp_activity r;
INSERT INTO visit_after SELECT 'erp_mcp_connections',sha256(convert_to(to_jsonb(r)::text,'UTF8')) FROM public.erp_mcp_connections r;
INSERT INTO visit_after SELECT 'erp_mcp_tokens',sha256(convert_to(to_jsonb(r)::text,'UTF8')) FROM public.erp_mcp_tokens r;
INSERT INTO visit_after SELECT 'erp_mcp_write_receipts',sha256(convert_to(to_jsonb(r)::text,'UTF8')) FROM public.erp_mcp_write_receipts r;
DO $$ DECLARE t regclass; who text; priv text; nonempty boolean; BEGIN
 IF EXISTS ((TABLE visit_before EXCEPT ALL TABLE visit_after) UNION ALL (TABLE visit_after EXCEPT ALL TABLE visit_before))
 THEN RAISE EXCEPTION '기존 행 변경'; END IF;
 FOREACH t IN ARRAY ARRAY['public.erp_site_assets'::regclass,'public.erp_visit_reason_history'::regclass,'public.erp_visits'::regclass,
 'public.erp_asset_replacements'::regclass,'public.erp_visit_reminders'::regclass] LOOP
  EXECUTE format('SELECT EXISTS(SELECT FROM %s)',t) INTO nonempty;
  IF nonempty THEN RAISE EXCEPTION '새 표에 기존 행이 있습니다 %',t; END IF;
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC,anon,authenticated',t);
  EXECUTE format('CREATE TRIGGER keep_rows BEFORE DELETE ON %s FOR EACH ROW EXECUTE FUNCTION public.erp_field_record_immutable()',t);
  EXECUTE format('CREATE TRIGGER keep_all BEFORE TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION public.erp_field_record_immutable()',t);
 END LOOP;
 FOREACH t IN ARRAY ARRAY['public.erp_site_assets'::regclass,'public.erp_visit_reason_history'::regclass,'public.erp_visits'::regclass,'public.erp_asset_replacements'::regclass,
 'public.erp_visit_reminders'::regclass,'public.erp_contracts'::regclass,'public.erp_activity'::regclass,'public.erp_mcp_connections'::regclass,
 'public.erp_mcp_tokens'::regclass,'public.erp_mcp_write_receipts'::regclass] LOOP
  IF NOT EXISTS(SELECT FROM pg_class WHERE oid=t AND relrowsecurity AND pg_get_userbyid(relowner)='simda_app')
   OR EXISTS(SELECT FROM pg_policy WHERE polrelid=t) THEN RAISE EXCEPTION '소유자/RLS 검사 실패 %',t; END IF;
  FOREACH who IN ARRAY ARRAY['anon','authenticated'] LOOP
   IF has_function_privilege(who,'public.erp_visit_contract_check()','EXECUTE') OR has_function_privilege(who,'public.erp_field_record_immutable()','EXECUTE') THEN RAISE EXCEPTION '트리거 권한 검사 실패'; END IF;
   FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
    IF has_table_privilege(who,t,priv) THEN RAISE EXCEPTION '표 권한 검사 실패 %',t; END IF;
   END LOOP;
   FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','REFERENCES'] LOOP
    IF has_any_column_privilege(who,t,priv) THEN RAISE EXCEPTION '열 권한 검사 실패 %',t; END IF;
   END LOOP;
  END LOOP;
 END LOOP;
END $$;
COMMIT;
