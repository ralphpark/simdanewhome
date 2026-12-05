-- 01·02 반영 뒤 simda_app에서 전체를 한 거래로 실행한다.
BEGIN;
DO $$ BEGIN IF current_user <> 'simda_app' THEN RAISE EXCEPTION 'simda_app 연결 필요'; END IF; END $$;
LOCK TABLE public.erp_approvals IN SHARE ROW EXCLUSIVE MODE;
CREATE TEMP TABLE approval_before ON COMMIT DROP AS SELECT id,sha256(convert_to(to_jsonb(r)::text,'UTF8')) h FROM public.erp_approvals r;
CREATE TABLE public.erp_visit_checks (
  visit_id uuid PRIMARY KEY REFERENCES public.erp_visits(id), items jsonb NOT NULL CHECK(jsonb_typeof(items)='array'),
  internal_note text NOT NULL, customer_note text NOT NULL, next_advice text NOT NULL, general_reason text NOT NULL, no_photo_reason text NOT NULL,
  included jsonb NOT NULL, excluded jsonb NOT NULL, save_key uuid, save_hash text, frozen boolean NOT NULL DEFAULT false, purged_at timestamptz, version integer NOT NULL DEFAULT 1,
  saved_by uuid NOT NULL REFERENCES public.erp_staff(id), saved_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.erp_field_photos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), site_id uuid NOT NULL REFERENCES public.erp_sites(id),
  visit_id uuid, asset_id uuid, item_id uuid, stage text NOT NULL CHECK(stage IN ('before','after')), input_hash text NOT NULL, object_key text NOT NULL UNIQUE, report_object_key text NOT NULL UNIQUE,
  state text NOT NULL CHECK(state IN ('reserved','ready','purging','purged')),
  sha256 text NOT NULL, bytes integer NOT NULL CHECK(bytes BETWEEN 1 AND 524288), caption text NOT NULL,
  report_sha256 text NOT NULL, report_bytes integer NOT NULL CHECK(report_bytes BETWEEN 1 AND 524288),
  include_in_report boolean NOT NULL DEFAULT false, request_key uuid NOT NULL UNIQUE,
  created_by uuid NOT NULL REFERENCES public.erp_staff(id), created_at timestamptz NOT NULL DEFAULT now(),
  retain_until date, purged_at timestamptz, archived_at timestamptz,
  CONSTRAINT erp_photo_parent_2b03 CHECK(num_nonnulls(visit_id,asset_id)=1),
  FOREIGN KEY(visit_id,site_id) REFERENCES public.erp_visits(id,site_id),
  FOREIGN KEY(item_id,site_id) REFERENCES public.erp_site_assets(id,site_id),
  FOREIGN KEY(asset_id,site_id) REFERENCES public.erp_site_assets(id,site_id),
  CHECK(state<>'ready' OR (num_nonnulls(bytes,sha256,report_bytes,report_sha256)=4
    AND sha256 ~ '^[0-9a-f]{64}$' AND report_sha256 ~ '^[0-9a-f]{64}$'))
);
CREATE TABLE public.erp_visit_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), visit_id uuid NOT NULL REFERENCES public.erp_visits(id),
  rev integer NOT NULL CHECK(rev>0), content jsonb, private_snapshot jsonb, request_key uuid NOT NULL UNIQUE, input_hash text NOT NULL, reason text,
  hold_until date, hold_reason text, CHECK(hold_until IS NULL OR nullif(btrim(hold_reason),'') IS NOT NULL), pdf bytea CHECK(octet_length(pdf) BETWEEN 1 AND 4194304),
  sha256 text CHECK(sha256 ~ '^[0-9a-f]{64}$'), retain_until date, purged_at timestamptz,
  created_by uuid NOT NULL REFERENCES public.erp_staff(id), created_at timestamptz NOT NULL DEFAULT now(),
  CHECK((purged_at IS NULL AND content IS NOT NULL AND private_snapshot IS NOT NULL) OR (purged_at IS NOT NULL AND retain_until IS NOT NULL AND content IS NULL AND private_snapshot IS NULL AND pdf IS NULL)),
  UNIQUE(visit_id,rev), UNIQUE(id,visit_id), CHECK((pdf IS NOT NULL AND sha256 IS NOT NULL AND encode(sha256(pdf),'hex')=sha256)
    OR (pdf IS NULL AND (sha256 IS NULL OR purged_at IS NOT NULL)))
);
ALTER TABLE public.erp_approvals ADD COLUMN visit_report_id uuid REFERENCES public.erp_visit_reports(id),
  ADD CONSTRAINT erp_approval_report_pair UNIQUE(visit_report_id,id),
  ADD CONSTRAINT erp_approval_request_2b CHECK(
    num_nonnulls(bill_id,withdrawal_id,quote_revision_id,visit_report_id)=1
    AND target_version>0 AND jsonb_typeof(snapshot)='object' AND (
      (kind='visit_report_send' AND visit_report_id IS NOT NULL AND snapshot_total=0) OR
      (snapshot_total BETWEEN 1 AND 9007199254740991 AND (
        (kind='tax_invoice_issue' AND bill_id IS NOT NULL) OR
        (kind='payple_withdrawal' AND withdrawal_id IS NOT NULL) OR
        (kind='quote_send' AND quote_revision_id IS NOT NULL))))) NOT VALID;
ALTER TABLE public.erp_approvals VALIDATE CONSTRAINT erp_approval_request_2b;
ALTER TABLE public.erp_approvals DROP CONSTRAINT erp_approval_request_v3;
CREATE UNIQUE INDEX erp_report_pending ON public.erp_approvals(visit_report_id)
  WHERE kind='visit_report_send' AND state IN ('pending','approved');
CREATE TABLE public.erp_visit_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), report_id uuid NOT NULL, approval_id uuid UNIQUE NOT NULL,
  mode text NOT NULL CHECK(mode IN ('smtp','manual')), message_id text UNIQUE,
  state text NOT NULL CHECK(state IN ('pending','sending','accepted','manual_done','failed','review','off')),
  attempts integer NOT NULL DEFAULT 0, claimed_at timestamptz, result_at timestamptz, delivered_by uuid REFERENCES public.erp_staff(id), error_class text,
  FOREIGN KEY(report_id,approval_id) REFERENCES public.erp_approvals(visit_report_id,id)
);
CREATE TABLE public.erp_visit_drive_copies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), report_id uuid NOT NULL REFERENCES public.erp_visit_reports(id),
  selected_by uuid NOT NULL REFERENCES public.erp_staff(id), connection_id uuid NOT NULL REFERENCES public.erp_drive_connections(id), folder_id text NOT NULL, file_id text,
  sha256 text CHECK(sha256 ~ '^[0-9a-f]{64}$'),
  state text NOT NULL CHECK(state IN ('pending','uploading','stored','review','paused')),
  attempts integer NOT NULL DEFAULT 0, next_at timestamptz NOT NULL DEFAULT now(), checked_at timestamptz, error_class text,
  UNIQUE(report_id,connection_id,folder_id), UNIQUE(connection_id,file_id),
  CHECK(state NOT IN ('stored','uploading') OR file_id IS NOT NULL)
);
CREATE TABLE public.erp_visit_recipients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), report_id uuid NOT NULL REFERENCES public.erp_visit_reports(id),
  source text, recipient text, reply_to text, subject text, include_survey boolean NOT NULL DEFAULT false CHECK(NOT include_survey),
  fingerprint text NOT NULL, verified_by uuid NOT NULL REFERENCES public.erp_staff(id),
  verified_at timestamptz NOT NULL DEFAULT now(), purged_at timestamptz, UNIQUE(id,report_id)
);
ALTER TABLE public.erp_approvals ADD COLUMN visit_recipient_id uuid,
  ADD CONSTRAINT erp_report_recipient_fk FOREIGN KEY(visit_recipient_id,visit_report_id)
    REFERENCES public.erp_visit_recipients(id,report_id),
  ADD CONSTRAINT erp_report_recipient_present CHECK((visit_report_id IS NULL)=(visit_recipient_id IS NULL));
CREATE UNIQUE INDEX field_one_asset_photo ON public.erp_field_photos(asset_id) WHERE asset_id IS NOT NULL AND archived_at IS NULL AND state IN ('ready','reserved');
CREATE INDEX field_photo_work ON public.erp_field_photos(state,created_at);
CREATE INDEX visit_report_versions ON public.erp_visit_reports(visit_id,rev DESC);
CREATE TRIGGER report_approval_fixed BEFORE UPDATE ON public.erp_approvals FOR EACH ROW WHEN
 (OLD.visit_report_id IS DISTINCT FROM NEW.visit_report_id OR OLD.visit_recipient_id IS DISTINCT FROM NEW.visit_recipient_id OR
  (OLD.visit_report_id IS NOT NULL AND ROW(OLD.kind,OLD.snapshot,OLD.snapshot_total,OLD.target_version,OLD.requested_by,OLD.assigned_to)
    IS DISTINCT FROM ROW(NEW.kind,NEW.snapshot,NEW.snapshot_total,NEW.target_version,NEW.requested_by,NEW.assigned_to)))
 EXECUTE FUNCTION public.erp_field_record_immutable();
CREATE TRIGGER check_identity BEFORE UPDATE OF visit_id ON public.erp_visit_checks FOR EACH ROW WHEN (OLD.visit_id<>NEW.visit_id) EXECUTE FUNCTION public.erp_field_record_immutable();
CREATE TRIGGER frozen_checks BEFORE UPDATE ON public.erp_visit_checks FOR EACH ROW WHEN
 (OLD.frozen AND ROW(OLD.items,OLD.internal_note,OLD.customer_note,OLD.next_advice,OLD.general_reason,OLD.no_photo_reason,OLD.included,OLD.excluded,OLD.purged_at) IS DISTINCT FROM
 ROW(NEW.items,NEW.internal_note,NEW.customer_note,NEW.next_advice,NEW.general_reason,NEW.no_photo_reason,NEW.included,NEW.excluded,NEW.purged_at) AND
 (current_setting('simda.field_purge',true) IS DISTINCT FROM 'on' OR NEW.purged_at IS NULL))
 EXECUTE FUNCTION public.erp_field_record_immutable();
CREATE TRIGGER photo_identity BEFORE UPDATE ON public.erp_field_photos FOR EACH ROW WHEN
 (ROW(OLD.id,OLD.site_id,OLD.visit_id,OLD.asset_id,OLD.item_id,OLD.stage,OLD.input_hash,OLD.object_key,OLD.report_object_key,OLD.sha256,OLD.bytes,OLD.report_sha256,OLD.report_bytes,OLD.include_in_report,OLD.request_key,OLD.created_by,OLD.created_at) IS DISTINCT FROM ROW(NEW.id,NEW.site_id,NEW.visit_id,NEW.asset_id,NEW.item_id,NEW.stage,NEW.input_hash,NEW.object_key,NEW.report_object_key,NEW.sha256,NEW.bytes,NEW.report_sha256,NEW.report_bytes,NEW.include_in_report,NEW.request_key,NEW.created_by,NEW.created_at)
  OR OLD.caption IS DISTINCT FROM NEW.caption AND NOT(NEW.state='purged' AND NEW.caption=''))
 EXECUTE FUNCTION public.erp_field_record_immutable();
CREATE TRIGGER report_fixed BEFORE UPDATE ON public.erp_visit_reports FOR EACH ROW WHEN
 (ROW(OLD.id,OLD.visit_id,OLD.rev,OLD.request_key,OLD.input_hash,OLD.created_by,OLD.created_at) IS DISTINCT FROM ROW(NEW.id,NEW.visit_id,NEW.rev,NEW.request_key,NEW.input_hash,NEW.created_by,NEW.created_at)
  OR OLD.sha256 IS NOT NULL AND OLD.sha256 IS DISTINCT FROM NEW.sha256
  OR (OLD.content IS DISTINCT FROM NEW.content OR OLD.private_snapshot IS DISTINCT FROM NEW.private_snapshot OR OLD.reason IS DISTINCT FROM NEW.reason OR OLD.pdf IS NOT NULL AND OLD.pdf IS DISTINCT FROM NEW.pdf)
    AND NOT (NEW.content IS NULL AND NEW.private_snapshot IS NULL AND NEW.reason IS NULL AND NEW.pdf IS NULL AND NEW.purged_at IS NOT NULL
     AND current_setting('simda.field_purge',true) IS NOT DISTINCT FROM 'on' AND NEW.retain_until<=(now() AT TIME ZONE 'Asia/Seoul')::date AND coalesce(NEW.hold_until,NEW.retain_until)<=(now() AT TIME ZONE 'Asia/Seoul')::date))
 EXECUTE FUNCTION public.erp_field_record_immutable();
CREATE TRIGGER recipient_fixed BEFORE UPDATE ON public.erp_visit_recipients FOR EACH ROW WHEN
 (ROW(NEW.id,NEW.report_id,NEW.include_survey,NEW.fingerprint,NEW.verified_by,NEW.verified_at) IS DISTINCT FROM ROW(OLD.id,OLD.report_id,OLD.include_survey,OLD.fingerprint,OLD.verified_by,OLD.verified_at)
  OR current_setting('simda.field_purge',true) IS DISTINCT FROM 'on' OR NEW.purged_at IS NULL OR num_nonnulls(NEW.recipient,NEW.reply_to,NEW.subject,NEW.source)>0)
 EXECUTE FUNCTION public.erp_field_record_immutable();
CREATE TRIGGER delivery_fixed BEFORE UPDATE ON public.erp_visit_deliveries FOR EACH ROW WHEN
 (ROW(OLD.id,OLD.report_id,OLD.approval_id,OLD.mode,OLD.message_id) IS DISTINCT FROM ROW(NEW.id,NEW.report_id,NEW.approval_id,NEW.mode,NEW.message_id))
 EXECUTE FUNCTION public.erp_field_record_immutable();
CREATE TRIGGER visit_copy_fixed BEFORE UPDATE ON public.erp_visit_drive_copies FOR EACH ROW WHEN
 (ROW(OLD.id,OLD.report_id,OLD.selected_by,OLD.connection_id,OLD.folder_id) IS DISTINCT FROM ROW(NEW.id,NEW.report_id,NEW.selected_by,NEW.connection_id,NEW.folder_id)
 OR OLD.file_id IS NOT NULL AND OLD.file_id IS DISTINCT FROM NEW.file_id OR OLD.sha256 IS NOT NULL AND OLD.sha256 IS DISTINCT FROM NEW.sha256)
 EXECUTE FUNCTION public.erp_field_record_immutable();
CREATE TEMP TABLE approval_after ON COMMIT DROP AS SELECT id,sha256(convert_to((to_jsonb(r)-ARRAY['visit_report_id','visit_recipient_id'])::text,'UTF8')) h FROM public.erp_approvals r;
DO $$ DECLARE t regclass; who text; priv text; n bigint; BEGIN
 IF EXISTS ((TABLE approval_before EXCEPT ALL TABLE approval_after) UNION ALL (TABLE approval_after EXCEPT ALL TABLE approval_before))
 OR EXISTS(SELECT FROM public.erp_approvals WHERE visit_report_id IS NOT NULL OR visit_recipient_id IS NOT NULL)
 THEN RAISE EXCEPTION '기존 결재 원장 변경'; END IF;

 FOREACH t IN ARRAY ARRAY['public.erp_visit_checks'::regclass,'public.erp_field_photos'::regclass,'public.erp_visit_reports'::regclass,'public.erp_visit_recipients'::regclass,'public.erp_visit_deliveries'::regclass,'public.erp_visit_drive_copies'::regclass] LOOP
  EXECUTE format('SELECT count(*) FROM %s',t) INTO n;
  IF n<>0 THEN RAISE EXCEPTION '새 표에 기존 행 %',t; END IF;
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC,anon,authenticated',t);
  EXECUTE format('CREATE TRIGGER keep_rows BEFORE DELETE ON %s FOR EACH ROW EXECUTE FUNCTION public.erp_field_record_immutable()',t);
  EXECUTE format('CREATE TRIGGER keep_all BEFORE TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION public.erp_field_record_immutable()',t);
 END LOOP;
 FOREACH t IN ARRAY ARRAY['public.erp_visit_checks'::regclass,'public.erp_field_photos'::regclass,'public.erp_visit_reports'::regclass,'public.erp_visit_recipients'::regclass,'public.erp_visit_deliveries'::regclass,'public.erp_visit_drive_copies'::regclass,'public.erp_approvals'::regclass] LOOP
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
