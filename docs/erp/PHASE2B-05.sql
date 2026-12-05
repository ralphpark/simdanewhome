-- 01 → 02 → 03 → 04 뒤 simda_app에서 한 거래로 실행한다.
BEGIN;
DO $$ BEGIN
 IF current_user<>'simda_app' THEN RAISE EXCEPTION 'simda_app 연결 필요'; END IF;
 PERFORM 'public.erp_visit_extras'::regclass;
END $$;
LOCK TABLE public.erp_visits, public.erp_field_photos, public.erp_visit_recipients, public.erp_approvals,
 public.erp_activity, public.erp_mcp_rate_buckets IN SHARE ROW EXCLUSIVE MODE;
CREATE TEMP TABLE request_before(t text,id text,h bytea) ON COMMIT DROP;
CREATE TEMP VIEW request_existing AS
 SELECT 'visit' t,id::text,sha256(convert_to((to_jsonb(v)-'survey_eligible')::text,'UTF8')) h FROM public.erp_visits v
 UNION ALL SELECT 'photo',id::text,sha256(convert_to((to_jsonb(p)-'service_request_id')::text,'UTF8')) FROM public.erp_field_photos p
 UNION ALL SELECT 'recipient',id::text,sha256(convert_to(to_jsonb(r)::text,'UTF8')) FROM public.erp_visit_recipients r
 UNION ALL SELECT 'approval',id::text,sha256(convert_to(to_jsonb(a)::text,'UTF8')) FROM public.erp_approvals a
 UNION ALL SELECT 'activity',id::text,sha256(convert_to(to_jsonb(a)::text,'UTF8')) FROM public.erp_activity a
 UNION ALL SELECT 'rate',concat_ws('/',encode(bucket_hash,'hex'),window_kind,starts_at),sha256(convert_to(to_jsonb(b)::text,'UTF8')) FROM public.erp_mcp_rate_buckets b;
INSERT INTO request_before TABLE request_existing;

CREATE TABLE public.erp_service_requests(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), site_id uuid NOT NULL, client_id uuid NOT NULL,
 assigned_to uuid NOT NULL CONSTRAINT erp_request_assignee REFERENCES public.erp_staff, created_by uuid NOT NULL CONSTRAINT erp_request_creator REFERENCES public.erp_staff,
 received_at timestamptz NOT NULL DEFAULT now(), channel text NOT NULL CHECK(channel IN ('phone','email','kakao','web')),
 source_kind text, source_id text, creation_key uuid NOT NULL UNIQUE, input_hash text NOT NULL,
 body text, priority text NOT NULL CHECK(priority IN ('normal','urgent')), state text NOT NULL DEFAULT 'received' CHECK(state IN ('received','scheduled','resolved','closed')),
 result text,remote_reason text,reply_via text,replied_at timestamptz,replied_by uuid CONSTRAINT erp_request_responder REFERENCES public.erp_staff,
 reply_summary text,close_reason text,closed_at timestamptz,previous_id uuid,purged_at timestamptz,version integer NOT NULL DEFAULT 1 CHECK(version>0),
 CONSTRAINT erp_request_web_source UNIQUE(source_kind,source_id),CONSTRAINT erp_request_site_pair UNIQUE(id,site_id),
 CONSTRAINT erp_request_site_client FOREIGN KEY(site_id,client_id) REFERENCES public.erp_sites(id,client_id),
 CONSTRAINT erp_request_previous FOREIGN KEY(previous_id,site_id) REFERENCES public.erp_service_requests(id,site_id),
 CHECK((channel='web' AND previous_id IS NULL AND source_kind IN ('booking','b2b') AND source_kind IS NOT NULL AND source_id IS NOT NULL)
   OR (source_kind IS NULL AND source_id IS NULL AND (channel<>'web' OR previous_id IS NOT NULL))),
 CHECK((state='closed')=(closed_at IS NOT NULL)),CHECK(reply_via IS NULL OR reply_via=channel),
 CHECK(purged_at IS NOT NULL OR (nullif(btrim(body),'') IS NOT NULL AND (state<>'resolved' OR result IS NOT NULL) AND
   (state<>'closed' OR close_reason IS NOT NULL OR num_nonnulls(result,reply_via,replied_at,replied_by,reply_summary)=5)))
);
CREATE INDEX erp_request_queue ON public.erp_service_requests(assigned_to,state,received_at);
CREATE TABLE public.erp_request_visits(
 request_id uuid NOT NULL,visit_id uuid NOT NULL,site_id uuid NOT NULL,linked_at timestamptz NOT NULL DEFAULT now(),released_at timestamptz,
 PRIMARY KEY(request_id,visit_id),CONSTRAINT erp_request_link_request FOREIGN KEY(request_id,site_id) REFERENCES public.erp_service_requests(id,site_id),
 CONSTRAINT erp_request_link_visit FOREIGN KEY(visit_id,site_id) REFERENCES public.erp_visits(id,site_id));
CREATE UNIQUE INDEX erp_request_one_visit ON public.erp_request_visits(request_id) WHERE released_at IS NULL;
CREATE INDEX erp_requests_by_visit ON public.erp_request_visits(visit_id);
ALTER TABLE public.erp_field_photos ADD COLUMN service_request_id uuid,
 ADD CONSTRAINT erp_photo_request_fk FOREIGN KEY(service_request_id,site_id) REFERENCES public.erp_service_requests(id,site_id),
 ADD CONSTRAINT erp_photo_parent_2b05 CHECK(num_nonnulls(visit_id,asset_id,service_request_id)=1) NOT VALID;
ALTER TABLE public.erp_field_photos VALIDATE CONSTRAINT erp_photo_parent_2b05;
ALTER TABLE public.erp_field_photos DROP CONSTRAINT erp_photo_parent_2b03;
CREATE INDEX field_photo_request ON public.erp_field_photos(service_request_id) WHERE archived_at IS NULL;
CREATE TRIGGER photo_request_fixed BEFORE UPDATE ON public.erp_field_photos FOR EACH ROW WHEN
 (OLD.service_request_id IS DISTINCT FROM NEW.service_request_id) EXECUTE FUNCTION public.erp_field_record_immutable();
CREATE FUNCTION public.erp_reopen_visit_requests() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 WITH released AS (UPDATE public.erp_request_visits SET released_at=now() WHERE visit_id=NEW.id AND released_at IS NULL RETURNING request_id)
 UPDATE public.erp_service_requests SET state='received',version=version+1 WHERE id IN(SELECT request_id FROM released) AND state='scheduled';
 RETURN NEW;
END $$;
CREATE TRIGGER reopen_visit_requests AFTER UPDATE OF state ON public.erp_visits FOR EACH ROW WHEN
 (NEW.state IN ('cancelled','missed') AND OLD.state<>NEW.state) EXECUTE FUNCTION public.erp_reopen_visit_requests();

ALTER TABLE public.erp_visits ADD COLUMN survey_eligible boolean NOT NULL DEFAULT false;
CREATE FUNCTION public.erp_mark_survey_eligible() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN NEW.survey_eligible:=OLD.survey_eligible OR (OLD.state<>'done' AND NEW.state='done'); RETURN NEW; END $$;
CREATE TRIGGER mark_survey_eligible BEFORE UPDATE OF state,survey_eligible ON public.erp_visits FOR EACH ROW EXECUTE FUNCTION public.erp_mark_survey_eligible();
ALTER TABLE public.erp_visit_recipients DROP CONSTRAINT erp_visit_recipients_include_survey_check;
CREATE TABLE public.erp_visit_surveys(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),visit_id uuid NOT NULL,report_id uuid NOT NULL,approval_id uuid NOT NULL UNIQUE,
 contract_id uuid CONSTRAINT erp_survey_contract REFERENCES public.erp_contracts(id),visit_month date CHECK(extract(day FROM visit_month)=1),
 state text NOT NULL CHECK(state IN ('reserved','released','open','answered','revoked','expired')),token_hash text UNIQUE CHECK(token_hash~'^[0-9a-f]{64}$'),
 expires_at timestamptz,score integer CHECK(score BETWEEN 1 AND 5),comment text CHECK(length(comment)<=200),answered_at timestamptz,purged_at timestamptz,
 task_id uuid UNIQUE CONSTRAINT erp_survey_task REFERENCES public.erp_tasks(id),
 CONSTRAINT erp_survey_report FOREIGN KEY(report_id,visit_id) REFERENCES public.erp_visit_reports(id,visit_id),
 CONSTRAINT erp_survey_approval FOREIGN KEY(report_id,approval_id) REFERENCES public.erp_approvals(visit_report_id,id),
 CHECK((token_hash IS NULL)=(expires_at IS NULL)), CHECK((contract_id IS NULL)=(visit_month IS NULL)),CHECK((state IN ('open','answered','expired','revoked'))=(token_hash IS NOT NULL AND expires_at IS NOT NULL)),
 CHECK((state='answered')=(score IS NOT NULL) AND (score IS NULL)=(answered_at IS NULL)));
CREATE UNIQUE INDEX erp_survey_one_visit ON public.erp_visit_surveys(visit_id) WHERE state<>'released';
CREATE UNIQUE INDEX erp_survey_recurring_month ON public.erp_visit_surveys(contract_id,visit_month) WHERE contract_id IS NOT NULL AND state<>'released';
CREATE FUNCTION public.erp_check_survey_slot() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF NOT EXISTS(SELECT FROM public.erp_visits v LEFT JOIN public.erp_contracts c ON c.id=v.contract_id
   WHERE v.id=NEW.visit_id AND v.state='done' AND v.survey_eligible AND NEW.contract_id IS NOT DISTINCT FROM
   CASE WHEN c.service_kind='monthly' THEN c.id END AND NEW.visit_month IS NOT DISTINCT FROM
   CASE WHEN c.service_kind='monthly' THEN date_trunc('month',v.actual_on)::date END)
 THEN RAISE EXCEPTION '완료 방문의 설문 조건을 확인해 주세요'; END IF;
 IF NEW.state<>'reserved' OR NOT EXISTS(SELECT FROM public.erp_approvals a JOIN public.erp_visit_recipients r ON r.id=a.visit_recipient_id
   WHERE a.id=NEW.approval_id AND a.visit_report_id=NEW.report_id AND a.kind='visit_report_send' AND a.state='pending'
     AND r.include_survey AND a.snapshot->>'mode'='smtp' AND a.snapshot->>'includeSurvey'='true')
 THEN RAISE EXCEPTION '설문을 포함한 메일 발송 결재가 필요합니다'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER survey_slot BEFORE INSERT ON public.erp_visit_surveys FOR EACH ROW EXECUTE FUNCTION public.erp_check_survey_slot();
CREATE FUNCTION public.erp_release_survey_slot() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN UPDATE public.erp_visit_surveys SET state='released' WHERE approval_id=NEW.id AND state='reserved'; RETURN NEW; END $$;
CREATE TRIGGER release_survey_slot AFTER UPDATE OF state ON public.erp_approvals FOR EACH ROW WHEN
 (NEW.kind='visit_report_send' AND NEW.state IN ('closed','rejected')) EXECUTE FUNCTION public.erp_release_survey_slot();
CREATE TABLE public.erp_survey_opt_outs(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),site_id uuid NOT NULL CONSTRAINT erp_opt_site REFERENCES public.erp_sites,
 fingerprint text NOT NULL CHECK(fingerprint~'^[0-9a-f]{64}$'),recorded_by uuid NOT NULL CONSTRAINT erp_opt_recorder REFERENCES public.erp_staff,
 recorded_at timestamptz NOT NULL DEFAULT now(),released_at timestamptz,released_by uuid CONSTRAINT erp_opt_releaser REFERENCES public.erp_staff,
 release_reason text,CHECK(num_nonnulls(released_at,released_by,release_reason) IN (0,3) AND (release_reason IS NULL OR btrim(release_reason)<>'')));
CREATE UNIQUE INDEX erp_survey_opt_active ON public.erp_survey_opt_outs(site_id,fingerprint) WHERE released_at IS NULL;
CREATE TRIGGER request_fixed BEFORE UPDATE ON public.erp_service_requests FOR EACH ROW WHEN
 (ROW(OLD.id,OLD.site_id,OLD.client_id,OLD.creation_key,OLD.created_by,OLD.received_at,OLD.channel,OLD.source_kind,OLD.source_id,OLD.previous_id,OLD.input_hash)
 IS DISTINCT FROM ROW(NEW.id,NEW.site_id,NEW.client_id,NEW.creation_key,NEW.created_by,NEW.received_at,NEW.channel,NEW.source_kind,NEW.source_id,NEW.previous_id,NEW.input_hash)) EXECUTE FUNCTION public.erp_field_record_immutable();
CREATE TRIGGER request_link_fixed BEFORE UPDATE ON public.erp_request_visits FOR EACH ROW WHEN
 (OLD.released_at IS NOT NULL OR ROW(OLD.request_id,OLD.visit_id,OLD.site_id,OLD.linked_at) IS DISTINCT FROM ROW(NEW.request_id,NEW.visit_id,NEW.site_id,NEW.linked_at)) EXECUTE FUNCTION public.erp_field_record_immutable();
CREATE FUNCTION public.erp_unsent_survey(approval uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT FROM public.erp_visit_deliveries WHERE approval_id=approval AND mode='smtp' AND state='failed')
$$;
CREATE TRIGGER survey_fixed BEFORE UPDATE ON public.erp_visit_surveys FOR EACH ROW WHEN
 (ROW(OLD.id,OLD.visit_id,OLD.report_id,OLD.approval_id,OLD.contract_id,OLD.visit_month) IS DISTINCT FROM ROW(NEW.id,NEW.visit_id,NEW.report_id,NEW.approval_id,NEW.contract_id,NEW.visit_month)
 OR OLD.token_hash IS NOT NULL AND ROW(OLD.token_hash,OLD.expires_at) IS DISTINCT FROM ROW(NEW.token_hash,NEW.expires_at)
    AND NOT (OLD.state='open' AND NEW.state='released' AND NEW.token_hash IS NULL)
 OR OLD.state<>NEW.state AND NOT ((OLD.state='reserved' AND NEW.state IN ('released','open')) OR (OLD.state='open' AND NEW.state IN ('answered','revoked','expired'))
    OR (OLD.state='open' AND NEW.state='released' AND public.erp_unsent_survey(OLD.approval_id)))
 OR OLD.state='answered' AND (ROW(OLD.score,OLD.answered_at) IS DISTINCT FROM ROW(NEW.score,NEW.answered_at) OR (OLD.task_id IS DISTINCT FROM NEW.task_id AND (OLD.task_id IS NOT NULL OR OLD.score>2)) OR OLD.comment IS DISTINCT FROM NEW.comment AND NEW.purged_at IS NULL))
 EXECUTE FUNCTION public.erp_field_record_immutable();
CREATE TRIGGER opt_fixed BEFORE UPDATE ON public.erp_survey_opt_outs FOR EACH ROW WHEN
 (OLD.released_at IS NOT NULL OR ROW(OLD.id,OLD.site_id,OLD.fingerprint,OLD.recorded_by,OLD.recorded_at) IS DISTINCT FROM ROW(NEW.id,NEW.site_id,NEW.fingerprint,NEW.recorded_by,NEW.recorded_at)) EXECUTE FUNCTION public.erp_field_record_immutable();
ALTER TABLE public.erp_mcp_rate_buckets ADD CONSTRAINT erp_rate_window_survey CHECK(window_kind IN ('minute','day_kst','survey_open','survey_submit')) NOT VALID;
ALTER TABLE public.erp_mcp_rate_buckets VALIDATE CONSTRAINT erp_rate_window_survey;
ALTER TABLE public.erp_mcp_rate_buckets DROP CONSTRAINT erp_mcp_rate_buckets_window_kind_check;
ALTER TABLE public.erp_activity ADD CONSTRAINT erp_activity_mcp_requests CHECK (
    (via IS NULL AND mcp_tool_name IS NULL AND mcp_result_count IS NULL)
    OR (via IS NOT DISTINCT FROM 'mcp' AND staff_id IS NOT NULL
      AND entity_id IS NULL AND note IS NULL AND changes IS NULL AND ip IS NULL
      AND mcp_tool_name IS NOT NULL AND mcp_tool_name IN (
        'initialize','notifications/initialized','server/discover','ping','tools/list','unknown_tool',
        'oauth_consent_granted','oauth_code_exchanged','oauth_reuse_revoked','oauth_staff_connection_revoked',
        'add_note','create_bill_draft','request_bill_approval',
        'find_opportunities','find_tasks','find_quotes','find_subscriptions','find_visits','find_service_requests','create_visit','create_quote_draft','create_opportunity','schedule_activity',
        'find_customers','find_sites','find_channels','find_bills','find_deposits',
        'find_receivables','find_receivable_bills','get_today_summary','get_payple_balance')
      AND (mcp_result_count IS NULL OR mcp_result_count >= 0))
  ) NOT VALID;
ALTER TABLE public.erp_activity VALIDATE CONSTRAINT erp_activity_mcp_requests;
ALTER TABLE public.erp_activity DROP CONSTRAINT erp_activity_mcp_visits;
ALTER TABLE public.erp_activity ADD CONSTRAINT erp_activity_requests CHECK(entity NOT IN ('service_request','visit_survey') OR
 (via IS NULL AND staff_id IS NOT NULL AND action IN ('create','update','read'))) NOT VALID;
ALTER TABLE public.erp_activity VALIDATE CONSTRAINT erp_activity_requests;
REVOKE ALL ON FUNCTION public.erp_unsent_survey(uuid),public.erp_reopen_visit_requests(),public.erp_mark_survey_eligible(),public.erp_check_survey_slot(),public.erp_release_survey_slot() FROM PUBLIC,anon,authenticated;
DO $$ DECLARE t regclass; r text; BEGIN
 FOREACH t IN ARRAY ARRAY['public.erp_service_requests'::regclass,'public.erp_request_visits'::regclass,'public.erp_visit_surveys'::regclass,'public.erp_survey_opt_outs'::regclass] LOOP
 EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY',t);
 EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC,anon,authenticated',t);
 EXECUTE format('CREATE TRIGGER keep_rows BEFORE DELETE ON %s FOR EACH ROW EXECUTE FUNCTION public.erp_field_record_immutable()',t);
 EXECUTE format('CREATE TRIGGER keep_all BEFORE TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION public.erp_field_record_immutable()',t);
 END LOOP;
 FOREACH t IN ARRAY ARRAY['public.erp_service_requests'::regclass,'public.erp_request_visits'::regclass,'public.erp_visit_surveys'::regclass,'public.erp_survey_opt_outs'::regclass,
 'public.erp_field_photos'::regclass,'public.erp_visits'::regclass,'public.erp_visit_recipients'::regclass,'public.erp_approvals'::regclass,'public.erp_activity'::regclass,'public.erp_mcp_rate_buckets'::regclass] LOOP
 IF NOT EXISTS(SELECT FROM pg_class WHERE oid=t AND relrowsecurity AND pg_get_userbyid(relowner)='simda_app') OR EXISTS(SELECT FROM pg_policy WHERE polrelid=t) THEN RAISE EXCEPTION '소유자·RLS 확인 %',t; END IF;
 FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
 IF has_table_privilege(r,t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR has_any_column_privilege(r,t,'SELECT,INSERT,UPDATE,REFERENCES') THEN RAISE EXCEPTION '표·열 권한 확인 %',t; END IF;
 END LOOP; END LOOP;
 IF EXISTS((TABLE request_before EXCEPT ALL TABLE request_existing) UNION ALL (TABLE request_existing EXCEPT ALL TABLE request_before))
 OR EXISTS(SELECT FROM public.erp_visits WHERE survey_eligible) OR EXISTS(SELECT FROM public.erp_field_photos WHERE service_request_id IS NOT NULL)
 OR EXISTS(SELECT FROM public.erp_service_requests UNION ALL SELECT FROM public.erp_request_visits UNION ALL SELECT FROM public.erp_visit_surveys UNION ALL SELECT FROM public.erp_survey_opt_outs)
 THEN RAISE EXCEPTION '기존 행·초기 상태 대조 실패'; END IF;
END $$;
DROP VIEW request_existing;
COMMIT;
