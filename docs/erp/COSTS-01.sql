-- 구독·고정비(대표 전용). 2B-01~05 뒤 simda_app에서 전체를 한 거래로 실행한다.
-- 새 표 3개와 활동 제약 1개만 더한다. 기존 표의 열·행은 바꾸지 않는다.
BEGIN;
DO $$ BEGIN
 IF current_user<>'simda_app' THEN RAISE EXCEPTION 'simda_app 연결 필요'; END IF;
 PERFORM 'public.erp_service_requests'::regclass;
 IF to_regclass('public.erp_costs') IS NOT NULL THEN RAISE EXCEPTION '이미 적용됨'; END IF;
END $$;
LOCK TABLE public.erp_channels,public.erp_staff,public.erp_activity IN SHARE ROW EXCLUSIVE MODE;
CREATE TEMP TABLE cost_before(t text,id text,h bytea) ON COMMIT DROP;
CREATE TEMP VIEW cost_existing AS
 SELECT 'channel' t,id::text,sha256(convert_to(to_jsonb(r)::text,'UTF8')) h FROM public.erp_channels r
 UNION ALL SELECT 'staff',id::text,sha256(convert_to(to_jsonb(r)::text,'UTF8')) FROM public.erp_staff r
 UNION ALL SELECT 'activity',id::text,sha256(convert_to(to_jsonb(r)::text,'UTF8')) FROM public.erp_activity r;
INSERT INTO cost_before TABLE cost_existing;

CREATE TABLE public.erp_costs(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),name text NOT NULL,
 category text NOT NULL,cycle text NOT NULL,amount numeric(12,2) NOT NULL,currency text NOT NULL,
 anchor_on date NOT NULL,auto_renew boolean NOT NULL DEFAULT true,payment_alias text,memo text,
 version integer NOT NULL DEFAULT 1,creation_key uuid NOT NULL CONSTRAINT erp_costs_creation_key_key UNIQUE,input_hash text NOT NULL,
 change_key uuid,change_hash text,
 created_by uuid NOT NULL CONSTRAINT erp_costs_created_by_fkey REFERENCES public.erp_staff(id),
 updated_by uuid NOT NULL CONSTRAINT erp_costs_updated_by_fkey REFERENCES public.erp_staff(id),
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),archived_at timestamptz,
 CONSTRAINT erp_cost_name CHECK(btrim(name)<>'' AND char_length(name)<=60),
 CONSTRAINT erp_cost_category CHECK(category IN ('hosting','database','domain','email','software','other')),
 CONSTRAINT erp_cost_cycle CHECK(cycle IN ('monthly','yearly')),
 CONSTRAINT erp_cost_amount CHECK(amount>0 AND amount<=100000000),
 CONSTRAINT erp_cost_currency CHECK(currency IN ('KRW','USD') AND (currency<>'KRW' OR amount=trunc(amount))),
 CONSTRAINT erp_cost_anchor CHECK(anchor_on BETWEEN '2000-01-01' AND '2099-12-31'),
 CONSTRAINT erp_cost_alias CHECK(payment_alias IS NULL OR (btrim(payment_alias)<>'' AND char_length(payment_alias)<=40)),
 CONSTRAINT erp_cost_memo CHECK(memo IS NULL OR (btrim(memo)<>'' AND char_length(memo)<=500)),
 CONSTRAINT erp_cost_version CHECK(version>0),
 CONSTRAINT erp_cost_hashes CHECK(input_hash ~ '^[0-9a-f]{64}$' AND num_nonnulls(change_key,change_hash) IN (0,2) AND (change_hash IS NULL OR change_hash ~ '^[0-9a-f]{64}$'))
);
-- 연결이 하나도 없으면 공통 비용이다.
CREATE TABLE public.erp_cost_channels(
 cost_id uuid NOT NULL CONSTRAINT erp_cost_channels_cost_id_fkey REFERENCES public.erp_costs(id),
 channel_id uuid NOT NULL CONSTRAINT erp_cost_channels_channel_id_fkey REFERENCES public.erp_channels(id),
 CONSTRAINT erp_cost_channels_pkey PRIMARY KEY(cost_id,channel_id)
);
CREATE INDEX erp_cost_channels_channel ON public.erp_cost_channels(channel_id);
CREATE TABLE public.erp_cost_settings(
 id integer PRIMARY KEY CONSTRAINT erp_cost_settings_one CHECK(id=1),usd_krw numeric(8,2) CONSTRAINT erp_cost_settings_rate CHECK(usd_krw IS NULL OR usd_krw>0),
 updated_by uuid CONSTRAINT erp_cost_settings_updated_by_fkey REFERENCES public.erp_staff(id),updated_at timestamptz,
 CONSTRAINT erp_cost_settings_writer CHECK(num_nonnulls(updated_by,updated_at) IN (0,2))
);
INSERT INTO public.erp_cost_settings(id) VALUES (1);
-- 해지는 보관(archived_at)으로 남긴다. 비용 행과 설정 행은 지울 수 없고, 처음 만든 사람·키는 바꿀 수 없다.
CREATE TRIGGER cost_identity BEFORE UPDATE ON public.erp_costs FOR EACH ROW WHEN
 (ROW(OLD.id,OLD.creation_key,OLD.input_hash,OLD.created_by,OLD.created_at) IS DISTINCT FROM ROW(NEW.id,NEW.creation_key,NEW.input_hash,NEW.created_by,NEW.created_at))
 EXECUTE FUNCTION public.erp_field_record_immutable();
CREATE TRIGGER setting_identity BEFORE UPDATE ON public.erp_cost_settings FOR EACH ROW WHEN (OLD.id IS DISTINCT FROM NEW.id)
 EXECUTE FUNCTION public.erp_field_record_immutable();
-- 활동 기록: 사람만, 바뀐 값(changes)·IP 없이 분류 메모만. 환율 설정은 항목 번호 없이 수정으로 남긴다.
ALTER TABLE public.erp_activity ADD CONSTRAINT erp_activity_costs CHECK(entity<>'cost' OR
 (via IS NULL AND staff_id IS NOT NULL AND changes IS NULL AND ip IS NULL AND action IN ('create','update','archive','restore')
  AND (entity_id IS NOT NULL OR action='update'))) NOT VALID;
ALTER TABLE public.erp_activity VALIDATE CONSTRAINT erp_activity_costs;
DO $$ DECLARE t regclass; r text; BEGIN
 FOREACH t IN ARRAY ARRAY['public.erp_costs'::regclass,'public.erp_cost_channels'::regclass,'public.erp_cost_settings'::regclass] LOOP
 EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY',t);
 EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC,anon,authenticated',t);
 IF t<>'public.erp_cost_channels'::regclass THEN
  EXECUTE format('CREATE TRIGGER keep_rows BEFORE DELETE ON %s FOR EACH ROW EXECUTE FUNCTION public.erp_field_record_immutable()',t);
 END IF;
 EXECUTE format('CREATE TRIGGER keep_all BEFORE TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION public.erp_field_record_immutable()',t);
 END LOOP;
 FOREACH t IN ARRAY ARRAY['public.erp_costs'::regclass,'public.erp_cost_channels'::regclass,'public.erp_cost_settings'::regclass,
 'public.erp_channels'::regclass,'public.erp_staff'::regclass,'public.erp_activity'::regclass] LOOP
 IF NOT EXISTS(SELECT FROM pg_class WHERE oid=t AND relrowsecurity AND pg_get_userbyid(relowner)='simda_app') OR EXISTS(SELECT FROM pg_policy WHERE polrelid=t) THEN RAISE EXCEPTION '소유자·RLS 확인 %',t; END IF;
 FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
 IF has_table_privilege(r,t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR has_any_column_privilege(r,t,'SELECT,INSERT,UPDATE,REFERENCES') THEN RAISE EXCEPTION '표·열 권한 확인 %',t; END IF;
 END LOOP; END LOOP;
 IF EXISTS((TABLE cost_before EXCEPT ALL TABLE cost_existing) UNION ALL (TABLE cost_existing EXCEPT ALL TABLE cost_before))
 OR EXISTS(SELECT FROM public.erp_costs UNION ALL SELECT FROM public.erp_cost_channels)
 OR (SELECT count(*) FROM public.erp_cost_settings WHERE id=1 AND usd_krw IS NULL AND updated_by IS NULL)<>1
 OR (SELECT count(*) FROM public.erp_cost_settings)<>1
 THEN RAISE EXCEPTION '기존 행·초기 상태 대조 실패'; END IF;
END $$;
DROP VIEW cost_existing;
COMMIT;
