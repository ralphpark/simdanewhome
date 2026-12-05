-- ① 다음에 simda_app으로 한 번 실행한다. valid_until과 covered_until은 끝 날짜를 포함하지 않는다.
BEGIN;
DO $$ BEGIN IF current_user <> 'simda_app' THEN RAISE EXCEPTION 'simda_app 연결 필요'; END IF; END $$;
LOCK TABLE public.erp_activity, public.erp_visits IN SHARE ROW EXCLUSIVE MODE;
CREATE TEMP TABLE visit_before ON COMMIT DROP AS
 SELECT 'visit' AS kind, sha256(convert_to(to_jsonb(r)::text,'UTF8')) AS hash FROM public.erp_visits r
 UNION ALL SELECT 'activity',sha256(convert_to(to_jsonb(r)::text,'UTF8')) FROM public.erp_activity r;
CREATE TABLE public.erp_closed_days (closed_on date PRIMARY KEY, name text NOT NULL, recorded_by uuid NOT NULL REFERENCES public.erp_staff(id), archived_at timestamptz);
CREATE TABLE public.erp_visit_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), contract_id uuid NOT NULL REFERENCES public.erp_subscription_terms(contract_id),
  rev integer NOT NULL CONSTRAINT erp_rule_rev CHECK(rev>0), cadence text NOT NULL CONSTRAINT erp_rule_cadence CHECK(cadence IN ('weekly','biweekly','monthly-nth','manual')),
  anchor_week date, weekday integer CONSTRAINT erp_rule_weekday CHECK(weekday BETWEEN 1 AND 7), first_n integer, second_n integer,
  second_weekday integer CONSTRAINT erp_rule_second_weekday CHECK(second_weekday BETWEEN 1 AND 7),
  starts_at time, ends_at time, assigned_to uuid NOT NULL REFERENCES public.erp_staff(id),
  valid_from date NOT NULL, valid_until date, confirmed_at timestamptz NOT NULL DEFAULT now(),
  confirmed_by uuid NOT NULL REFERENCES public.erp_staff(id), source_text text NOT NULL, previous_contract_id uuid REFERENCES public.erp_contracts(id),
  CONSTRAINT erp_rule_period CHECK(valid_until IS NULL OR valid_from<=valid_until),
  CONSTRAINT erp_rule_time CHECK(num_nonnulls(starts_at,ends_at)=0 OR (num_nonnulls(starts_at,ends_at)=2 AND starts_at<ends_at)),
  CONSTRAINT erp_rule_day CHECK((cadence='manual')=(weekday IS NULL)),
  CONSTRAINT erp_rule_cadence_slots CHECK((cadence IN ('weekly','biweekly','manual') AND num_nonnulls(first_n,second_n)=0)
     OR (cadence='monthly-nth' AND first_n IS NOT NULL AND second_n IS NULL)
     OR (cadence='monthly-nth' AND num_nonnulls(first_n,second_n)=2)),
  CONSTRAINT erp_rule_second_slot CHECK((second_n IS NULL)=(second_weekday IS NULL)),
  CONSTRAINT erp_rule_ordinals CHECK(first_n IN (-1,1,2,3,4) AND second_n IN (-1,1,2,3,4)),
  CONSTRAINT erp_rule_distinct_slots CHECK(second_n IS NULL OR weekday<>second_weekday OR
    (first_n<>second_n AND NOT (4 IN (first_n,second_n) AND -1 IN (first_n,second_n)))),
  CONSTRAINT erp_rule_anchor CHECK((cadence='biweekly')=(anchor_week IS NOT NULL)),
  CONSTRAINT erp_rule_anchor_day CHECK(anchor_week IS NULL OR extract(isodow FROM anchor_week)=1),
  UNIQUE(contract_id,rev), UNIQUE(id,contract_id)
);
CREATE UNIQUE INDEX erp_visit_one_open_rule ON public.erp_visit_rules(contract_id) WHERE valid_until IS NULL;
ALTER TABLE public.erp_visits ADD COLUMN rule_id uuid, ADD COLUMN occurrence_key text, ADD COLUMN nominal_on date,
  ADD COLUMN review_reason text, ADD COLUMN assignment_review boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT erp_visit_rule_contract FOREIGN KEY(rule_id,contract_id) REFERENCES public.erp_visit_rules(id,contract_id),
  ADD CONSTRAINT erp_visit_origin CHECK(num_nonnulls(rule_id,occurrence_key,nominal_on)=0 OR
      (contract_id IS NOT NULL AND num_nonnulls(rule_id,occurrence_key,nominal_on)=3)),
  ADD CONSTRAINT erp_visit_once_per_slot UNIQUE(contract_id,occurrence_key);
CREATE TABLE public.erp_visit_occurrence_links (
  contract_id uuid NOT NULL, occurrence_key text NOT NULL, rule_id uuid NOT NULL, nominal_on date NOT NULL,
  visit_id uuid NOT NULL UNIQUE, site_id uuid NOT NULL, recorded_by uuid NOT NULL REFERENCES public.erp_staff(id),
  reason text NOT NULL, recorded_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(contract_id,occurrence_key),
  FOREIGN KEY(rule_id,contract_id) REFERENCES public.erp_visit_rules(id,contract_id),
  FOREIGN KEY(visit_id,site_id) REFERENCES public.erp_visits(id,site_id)
);
CREATE TRIGGER visit_link_fixed BEFORE UPDATE ON public.erp_visit_occurrence_links FOR EACH ROW EXECUTE FUNCTION public.erp_field_record_immutable();
CREATE TABLE public.erp_visit_generation (
  contract_id uuid PRIMARY KEY REFERENCES public.erp_subscription_terms(contract_id), introduced_on date NOT NULL,
  covered_until date, attempted_at timestamptz
);
CREATE INDEX erp_visit_generation_queue ON public.erp_visit_generation(attempted_at,contract_id);
CREATE TRIGGER visit_rule_fixed BEFORE UPDATE ON public.erp_visit_rules FOR EACH ROW WHEN
 (ROW(NEW.id,NEW.contract_id,NEW.rev,NEW.cadence,NEW.anchor_week,NEW.weekday,NEW.first_n,NEW.second_n,NEW.second_weekday,NEW.starts_at,NEW.ends_at,NEW.assigned_to,NEW.valid_from,NEW.confirmed_at,NEW.confirmed_by,NEW.source_text,NEW.previous_contract_id)
  IS DISTINCT FROM ROW(OLD.id,OLD.contract_id,OLD.rev,OLD.cadence,OLD.anchor_week,OLD.weekday,OLD.first_n,OLD.second_n,OLD.second_weekday,OLD.starts_at,OLD.ends_at,OLD.assigned_to,OLD.valid_from,OLD.confirmed_at,OLD.confirmed_by,OLD.source_text,OLD.previous_contract_id) OR
  OLD.valid_until IS NOT NULL AND NEW.valid_until IS DISTINCT FROM OLD.valid_until)
 EXECUTE FUNCTION public.erp_field_record_immutable();
CREATE TRIGGER visit_origin_fixed BEFORE UPDATE ON public.erp_visits FOR EACH ROW WHEN
 (ROW(OLD.rule_id,OLD.nominal_on,OLD.occurrence_key) IS DISTINCT FROM ROW(NEW.rule_id,NEW.nominal_on,NEW.occurrence_key))
 EXECUTE FUNCTION public.erp_field_record_immutable();
-- 기존 활동 종류와 MCP 원장의 제약을 유지한다. 자동 작업은 주체를 비워 직원 행동과 구분한다.
ALTER TABLE public.erp_activity ADD CONSTRAINT erp_activity_visit_rules CHECK
 (entity NOT IN ('visit_rule','closed_day') OR
  (via IS NULL AND action IN ('create','update') AND (entity='visit_rule' AND entity_id IS NOT NULL OR entity='closed_day' AND staff_id IS NOT NULL))) NOT VALID;
ALTER TABLE public.erp_activity VALIDATE CONSTRAINT erp_activity_visit_rules;
CREATE TEMP TABLE visit_after ON COMMIT DROP AS
 SELECT 'visit' AS kind, sha256(convert_to((to_jsonb(r)-ARRAY['rule_id','occurrence_key','nominal_on','review_reason','assignment_review'])::text,'UTF8')) AS hash FROM public.erp_visits r
 UNION ALL SELECT 'activity',sha256(convert_to(to_jsonb(r)::text,'UTF8')) FROM public.erp_activity r;
DO $$ DECLARE t regclass; who text; priv text; n bigint; BEGIN
 IF EXISTS ((TABLE visit_before EXCEPT ALL TABLE visit_after) UNION ALL (TABLE visit_after EXCEPT ALL TABLE visit_before))
 OR EXISTS (SELECT FROM public.erp_visits WHERE num_nonnulls(rule_id,occurrence_key,nominal_on,review_reason)<>0 OR assignment_review)
 THEN RAISE EXCEPTION '기존 방문·활동 변경'; END IF;
 FOREACH t IN ARRAY ARRAY['public.erp_closed_days'::regclass,'public.erp_visit_rules'::regclass,'public.erp_visit_occurrence_links'::regclass,'public.erp_visit_generation'::regclass] LOOP
  EXECUTE format('SELECT count(*) FROM %s',t) INTO n;
  IF n<>0 THEN RAISE EXCEPTION '새 표에 기존 행 %',t; END IF;
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC,anon,authenticated',t);
  EXECUTE format('CREATE TRIGGER keep_rows BEFORE DELETE ON %s FOR EACH ROW EXECUTE FUNCTION public.erp_field_record_immutable()',t);
  EXECUTE format('CREATE TRIGGER keep_all BEFORE TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION public.erp_field_record_immutable()',t);
 END LOOP;
 FOREACH t IN ARRAY ARRAY['public.erp_closed_days'::regclass,'public.erp_visit_rules'::regclass,'public.erp_visit_occurrence_links'::regclass,'public.erp_visit_generation'::regclass,'public.erp_visits'::regclass,'public.erp_activity'::regclass] LOOP
  IF NOT EXISTS(SELECT FROM pg_class WHERE oid=t AND relrowsecurity AND pg_get_userbyid(relowner)='simda_app')
   OR EXISTS(SELECT FROM pg_policy WHERE polrelid=t) THEN RAISE EXCEPTION '소유자/RLS 검사 실패 %',t; END IF;
  FOREACH who IN ARRAY ARRAY['anon','authenticated'] LOOP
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
