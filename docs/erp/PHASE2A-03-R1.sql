-- ③ 적용 후 이 변경을 서버 배포 전에 적용한다. 기존 초대는 승인 당시 이름 미기록으로 표시한다.
BEGIN;
DO $$ BEGIN IF current_user <> 'simda_app' THEN RAISE EXCEPTION 'simda_app 필요'; END IF; END $$;
LOCK TABLE public.erp_sign_requests IN ACCESS EXCLUSIVE MODE;
CREATE TEMP TABLE signing_before ON COMMIT DROP AS SELECT count(*) AS rows FROM public.erp_sign_requests;
ALTER TABLE public.erp_sign_requests ADD COLUMN requester_name text, ADD COLUMN approver_name text;
CREATE TRIGGER sign_staff_names_fixed BEFORE UPDATE ON public.erp_sign_requests FOR EACH ROW WHEN
 (ROW(OLD.requester_name, OLD.approver_name) IS DISTINCT FROM ROW(NEW.requester_name, NEW.approver_name))
 EXECUTE FUNCTION public.erp_quote_immutable();
DO $$ DECLARE t regclass := 'public.erp_sign_requests'::regclass; who text; priv text; BEGIN
 IF (SELECT rows FROM signing_before) <> (SELECT count(*) FROM public.erp_sign_requests)
 THEN RAISE EXCEPTION '기존 초대 행 수 변경'; END IF;
 IF NOT EXISTS(SELECT FROM pg_class WHERE oid=t AND relrowsecurity AND pg_get_userbyid(relowner)='simda_app')
   OR EXISTS(SELECT FROM pg_policy WHERE polrelid=t) THEN RAISE EXCEPTION '소유자·RLS 검사 실패'; END IF;
 FOREACH who IN ARRAY ARRAY['anon','authenticated'] LOOP
 FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','REFERENCES','TRIGGER','TRUNCATE'] LOOP
 IF has_table_privilege(who,t,priv) THEN RAISE EXCEPTION '표 권한 검사 실패'; END IF; END LOOP;
 FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','REFERENCES'] LOOP
 IF has_any_column_privilege(who,t,priv) THEN RAISE EXCEPTION '열 권한 검사 실패'; END IF; END LOOP;
 END LOOP; END $$;
COMMIT;
