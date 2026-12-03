BEGIN;
DO $$ BEGIN IF current_user <> 'simda_app' THEN RAISE EXCEPTION 'simda_app 필요'; END IF; END $$;
LOCK TABLE public.erp_contracts,public.erp_bills,public.erp_activity,public.erp_tasks,public.erp_mcp_connections,public.erp_mcp_tokens IN SHARE ROW EXCLUSIVE MODE;
CREATE TABLE public.erp_job_leases (
 key text PRIMARY KEY, holder uuid NOT NULL, expires_at timestamptz NOT NULL
);
CREATE TEMP TABLE subscription_before ON COMMIT DROP AS SELECT
  (SELECT count(*) FROM public.erp_contracts) contracts,(SELECT count(*) FROM public.erp_bills) bills,
  (SELECT count(*) FROM public.erp_mcp_connections) connections,(SELECT count(*) FROM public.erp_mcp_tokens) tokens,
  (SELECT count(*) FROM public.erp_activity) activities,(SELECT count(*) FROM public.erp_tasks) tasks,
  (SELECT count(*) FROM public.erp_job_leases) leases;

CREATE TABLE public.erp_subscription_terms (
 contract_id uuid PRIMARY KEY REFERENCES public.erp_contracts(id), previous_id uuid UNIQUE REFERENCES public.erp_contracts(id),
 start_on date NOT NULL, signed_end_on date NOT NULL,current_end_on date NOT NULL, activated_on date NOT NULL,
 monthly_total bigint NOT NULL CHECK(monthly_total BETWEEN 1 AND 9007199254740991), visit_cycle text NOT NULL CHECK(btrim(visit_cycle)<>''),
 auto_renew boolean NOT NULL,renew_months integer,notice_days integer NOT NULL CHECK(notice_days BETWEEN 0 AND 365),
 partial_month_rule text NOT NULL CHECK(partial_month_rule IN ('confirm','full','prorate')),
 stop_on date,stop_reason text,stop_by uuid REFERENCES public.erp_staff(id),
 CHECK(start_on<=signed_end_on AND signed_end_on<=current_end_on),CHECK(previous_id IS DISTINCT FROM contract_id),
 CHECK((auto_renew AND renew_months IS NOT NULL AND renew_months BETWEEN 1 AND 120) OR (NOT auto_renew AND renew_months IS NULL)),
 CHECK(num_nonnulls(stop_on,stop_reason,stop_by) IN (0,3) AND (stop_on IS NULL OR stop_on>=start_on))
);
CREATE TABLE public.erp_contract_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),contract_id uuid NOT NULL REFERENCES public.erp_contracts(id),
 event text NOT NULL CHECK(event IN ('activate','conditions','reassign','renew','renew_backlog','ended','notice7','notice30','review','backlog','sync_failure','bill','replacement','stop','stop_bill')),effective_on date NOT NULL,note text NOT NULL,old_end date,new_end date,staff_id uuid REFERENCES public.erp_staff(id),
 task_id uuid UNIQUE REFERENCES public.erp_tasks(id),dm_claimed_at timestamptz,dm_attempts integer NOT NULL DEFAULT 0 CHECK(dm_attempts>=0),dm_next_attempt_at timestamptz,dm_state text CHECK(dm_state IN ('pending','claimed','sent','off','review')),at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(contract_id,event,effective_on)
);
CREATE INDEX erp_contract_dm_pending ON public.erp_contract_events(dm_next_attempt_at,at,id) WHERE dm_state='pending';
ALTER TABLE public.erp_contracts ADD COLUMN sync_failures integer NOT NULL DEFAULT 0 CHECK(sync_failures>=0);
ALTER TABLE public.erp_contracts ADD CONSTRAINT erp_contract_id_kind UNIQUE(id,service_kind);
CREATE TABLE public.erp_contract_bills (
 contract_id uuid NOT NULL REFERENCES public.erp_contracts(id),supply_month date NOT NULL CHECK(extract(day from supply_month)=1),
 service_kind text NOT NULL CHECK(service_kind IN ('once','monthly')),bill_id uuid NOT NULL UNIQUE REFERENCES public.erp_bills(id),
 origin text NOT NULL CHECK(origin IN ('automatic','staff','linked')),staff_id uuid REFERENCES public.erp_staff(id),reason text, created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(contract_id,service_kind) REFERENCES public.erp_contracts(id,service_kind),
 CHECK(origin<>'linked' OR (reason IS NOT NULL AND btrim(reason)<>'')),
 PRIMARY KEY(contract_id,supply_month), CHECK((origin='automatic')=(staff_id IS NULL))
);
CREATE UNIQUE INDEX erp_contract_once_bill ON public.erp_contract_bills(contract_id) WHERE service_kind='once';
CREATE TRIGGER erp_contract_bill_source_fixed BEFORE UPDATE OR DELETE ON public.erp_contract_bills FOR EACH ROW EXECUTE FUNCTION public.erp_quote_immutable();
CREATE TRIGGER erp_subscription_fixed BEFORE UPDATE ON public.erp_subscription_terms FOR EACH ROW WHEN
 (ROW(OLD.contract_id,OLD.start_on,OLD.signed_end_on,OLD.monthly_total,OLD.visit_cycle,OLD.auto_renew,OLD.renew_months,OLD.notice_days,OLD.partial_month_rule,OLD.activated_on)
 IS DISTINCT FROM ROW(NEW.contract_id,NEW.start_on,NEW.signed_end_on,NEW.monthly_total,NEW.visit_cycle,NEW.auto_renew,NEW.renew_months,NEW.notice_days,NEW.partial_month_rule,NEW.activated_on)
 OR NEW.current_end_on<OLD.current_end_on OR (OLD.stop_on IS NOT NULL AND ROW(OLD.stop_on,OLD.stop_reason,OLD.stop_by) IS DISTINCT FROM ROW(NEW.stop_on,NEW.stop_reason,NEW.stop_by))
 OR (OLD.previous_id IS NOT NULL AND NEW.previous_id IS DISTINCT FROM OLD.previous_id)) EXECUTE FUNCTION public.erp_quote_immutable();
CREATE TRIGGER erp_subscription_keep BEFORE DELETE ON public.erp_subscription_terms FOR EACH ROW EXECUTE FUNCTION public.erp_quote_immutable();
CREATE TRIGGER erp_contract_event_fixed BEFORE UPDATE ON public.erp_contract_events FOR EACH ROW WHEN
 (ROW(OLD.id,OLD.contract_id,OLD.event,OLD.effective_on,OLD.note,OLD.old_end,OLD.new_end,OLD.staff_id,OLD.at)
 IS DISTINCT FROM ROW(NEW.id,NEW.contract_id,NEW.event,NEW.effective_on,NEW.note,NEW.old_end,NEW.new_end,NEW.staff_id,NEW.at)
 OR (OLD.task_id IS NOT NULL AND OLD.task_id IS DISTINCT FROM NEW.task_id)) EXECUTE FUNCTION public.erp_quote_immutable();
CREATE TRIGGER erp_contract_event_keep BEFORE DELETE ON public.erp_contract_events FOR EACH ROW EXECUTE FUNCTION public.erp_quote_immutable();
ALTER TABLE public.erp_mcp_connections ADD CONSTRAINT erp_mcp_connections_scopes_subscriptions
  CHECK (scopes @> ARRAY['erp:read'] AND scopes <@ ARRAY['erp:read','erp:payple:read','erp:request','erp:crm:read','erp:quotes:read','erp:subscriptions:read']) NOT VALID;
ALTER TABLE public.erp_mcp_connections VALIDATE CONSTRAINT erp_mcp_connections_scopes_subscriptions;
ALTER TABLE public.erp_mcp_connections DROP CONSTRAINT erp_mcp_connections_scopes_quotes;

ALTER TABLE public.erp_mcp_tokens ADD CONSTRAINT erp_mcp_tokens_scopes_subscriptions
  CHECK (scopes @> ARRAY['erp:read'] AND scopes <@ ARRAY['erp:read','erp:payple:read','erp:request','erp:crm:read','erp:quotes:read','erp:subscriptions:read']) NOT VALID;
ALTER TABLE public.erp_mcp_tokens VALIDATE CONSTRAINT erp_mcp_tokens_scopes_subscriptions;
ALTER TABLE public.erp_mcp_tokens DROP CONSTRAINT erp_mcp_tokens_scopes_quotes;

ALTER TABLE public.erp_activity ADD CONSTRAINT erp_activity_mcp_subscriptions CHECK (
    (via IS NULL AND mcp_tool_name IS NULL AND mcp_result_count IS NULL)
    OR (via IS NOT DISTINCT FROM 'mcp' AND staff_id IS NOT NULL
      AND entity_id IS NULL AND note IS NULL AND changes IS NULL AND ip IS NULL
      AND mcp_tool_name IS NOT NULL AND mcp_tool_name IN (
        'initialize','notifications/initialized','server/discover','ping','tools/list','unknown_tool',
        'oauth_consent_granted','oauth_code_exchanged','oauth_reuse_revoked','oauth_staff_connection_revoked',
        'add_note','create_bill_draft','request_bill_approval',
        'find_opportunities','find_tasks','find_quotes','find_subscriptions','create_quote_draft','create_opportunity','schedule_activity',
        'find_customers','find_sites','find_channels','find_bills','find_deposits',
        'find_receivables','find_receivable_bills','get_today_summary','get_payple_balance')
      AND (mcp_result_count IS NULL OR mcp_result_count >= 0))
  ) NOT VALID;
ALTER TABLE public.erp_activity VALIDATE CONSTRAINT erp_activity_mcp_subscriptions;
ALTER TABLE public.erp_activity DROP CONSTRAINT erp_activity_mcp_quotes;

ALTER TABLE public.erp_job_leases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.erp_job_leases FROM PUBLIC,anon,authenticated;
ALTER TABLE public.erp_subscription_terms ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.erp_subscription_terms FROM PUBLIC,anon,authenticated;
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.erp_subscription_terms FOR EACH STATEMENT EXECUTE FUNCTION public.erp_quote_immutable();
ALTER TABLE public.erp_contract_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.erp_contract_events FROM PUBLIC,anon,authenticated;
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.erp_contract_events FOR EACH STATEMENT EXECUTE FUNCTION public.erp_quote_immutable();
ALTER TABLE public.erp_contract_bills ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.erp_contract_bills FROM PUBLIC,anon,authenticated;
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.erp_contract_bills FOR EACH STATEMENT EXECUTE FUNCTION public.erp_quote_immutable();

DO $$ DECLARE t regclass; who text; priv text; BEGIN
 IF NOT EXISTS(SELECT FROM subscription_before WHERE contracts=(SELECT count(*) FROM public.erp_contracts) AND bills=(SELECT count(*) FROM public.erp_bills)
   AND tokens=(SELECT count(*) FROM public.erp_mcp_tokens) AND connections=(SELECT count(*) FROM public.erp_mcp_connections) AND activities=(SELECT count(*) FROM public.erp_activity) AND tasks=(SELECT count(*) FROM public.erp_tasks)
   AND leases=(SELECT count(*) FROM public.erp_job_leases)) THEN RAISE EXCEPTION '기존 행 수 변경'; END IF;
 FOREACH t IN ARRAY ARRAY['public.erp_contracts'::regclass,'public.erp_bills'::regclass,'public.erp_job_leases'::regclass,'public.erp_subscription_terms'::regclass,'public.erp_contract_events'::regclass,'public.erp_contract_bills'::regclass,'public.erp_activity'::regclass,'public.erp_mcp_connections'::regclass,'public.erp_mcp_tokens'::regclass] LOOP
 IF NOT EXISTS(SELECT FROM pg_class WHERE oid=t AND relrowsecurity AND pg_get_userbyid(relowner)='simda_app') OR EXISTS(SELECT FROM pg_policy WHERE polrelid=t) THEN RAISE EXCEPTION '소유자·RLS 검사 실패 %',t; END IF;
 FOREACH who IN ARRAY ARRAY['anon','authenticated'] LOOP
 FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','REFERENCES','TRIGGER','TRUNCATE'] LOOP
 IF has_table_privilege(who,t,priv) THEN RAISE EXCEPTION '표 권한 검사 실패 %',t; END IF; END LOOP;
 FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','REFERENCES'] LOOP
 IF has_any_column_privilege(who,t,priv) THEN RAISE EXCEPTION '열 권한 검사 실패 %',t; END IF; END LOOP;
 END LOOP; END LOOP; END $$;
COMMIT;
