BEGIN;
DO $$ BEGIN IF current_user <> 'simda_app' THEN RAISE EXCEPTION 'simda_app 필요'; END IF; END $$;
LOCK TABLE public.erp_approvals, public.erp_quote_revisions, public.erp_quote_files, public.erp_opportunities IN SHARE ROW EXCLUSIVE MODE;
CREATE TEMP TABLE sign_before ON COMMIT DROP AS SELECT
 (SELECT count(*) FROM public.erp_approvals) a,(SELECT count(*) FROM public.erp_quote_revisions) r,
 (SELECT count(*) FROM public.erp_quote_files) f,(SELECT count(*) FROM public.erp_opportunities) o;

ALTER TABLE public.erp_approvals
  ADD COLUMN quote_revision_id uuid REFERENCES public.erp_quote_revisions(id),
  ADD CONSTRAINT erp_approval_quote_pair UNIQUE(quote_revision_id, id),
  ADD CONSTRAINT erp_approval_request_v3 CHECK (
    num_nonnulls(bill_id,withdrawal_id,quote_revision_id)=1 AND
    ((kind='tax_invoice_issue' AND bill_id IS NOT NULL) OR
     (kind='payple_withdrawal' AND withdrawal_id IS NOT NULL) OR
     (kind='quote_send' AND quote_revision_id IS NOT NULL)) AND
    target_version>0 AND jsonb_typeof(snapshot)='object' AND snapshot_total BETWEEN 1 AND 9007199254740991
  ) NOT VALID;
ALTER TABLE public.erp_approvals VALIDATE CONSTRAINT erp_approval_request_v3;
ALTER TABLE public.erp_approvals DROP CONSTRAINT erp_approval_request_v2;
CREATE UNIQUE INDEX erp_quote_pending_approval ON public.erp_approvals(quote_revision_id)
  WHERE kind='quote_send' AND state IN ('pending','approved');
CREATE TABLE public.erp_sign_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), quote_id uuid NOT NULL, revision_id uuid NOT NULL,
  approval_id uuid NOT NULL UNIQUE, token_hash text UNIQUE CHECK(token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL, state text NOT NULL
    CHECK (state IN ('preparing','open','signed','declined','expired','revoked')),
  created_at timestamptz NOT NULL DEFAULT now(), closed_at timestamptz, close_reason text,purge_views_after date,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '168 hours'),
  CHECK ((state='open')=(token_hash IS NOT NULL)), CHECK ((state IN ('preparing','open'))=(closed_at IS NULL)), UNIQUE(id, revision_id),
  FOREIGN KEY (revision_id, quote_id) REFERENCES public.erp_quote_revisions(id, quote_id),
  FOREIGN KEY (revision_id, approval_id) REFERENCES public.erp_approvals(quote_revision_id, id)
);
CREATE UNIQUE INDEX erp_quote_live_request ON public.erp_sign_requests(quote_id)
  WHERE state IN ('preparing','open');
CREATE TABLE public.erp_sign_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), request_id uuid NOT NULL REFERENCES public.erp_sign_requests(id),
  event text NOT NULL CHECK (event IN ('viewed','declined','expired','revoked','signed','manual_done')),
  at timestamptz NOT NULL DEFAULT now(),ip inet,device text,UNIQUE(id,request_id)
);
CREATE TABLE public.erp_signature_evidence (
  request_id uuid PRIMARY KEY, revision_id uuid NOT NULL, view_id uuid NOT NULL,signer_name text NOT NULL,capacity text NOT NULL,
  method text NOT NULL CHECK(method IN ('typed','draw')),typed text,signature_png bytea,
  CHECK ((method='typed' AND typed=signer_name AND typed IS NOT NULL AND signature_png IS NULL)
    OR (method='draw' AND typed IS NULL AND signature_png IS NOT NULL AND octet_length(signature_png) BETWEEN 1 AND 131072)),
  signed_at timestamptz NOT NULL,ip inet,device text,consent_at timestamptz NOT NULL,
  consent_version text NOT NULL,consent_text text NOT NULL,privacy_version text NOT NULL,privacy_text text NOT NULL,
  verification text NOT NULL CHECK(verification IN ('이메일 링크','수동 전달 링크')),
  original_hash text NOT NULL CHECK(original_hash ~ '^[0-9a-f]{64}$'),completed_hash text NOT NULL CHECK(completed_hash ~ '^[0-9a-f]{64}$'),
  FOREIGN KEY(view_id, request_id) REFERENCES public.erp_sign_events(id,request_id),
  FOREIGN KEY (request_id, revision_id) REFERENCES public.erp_sign_requests(id, revision_id)
);
CREATE TABLE public.erp_contracts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), quote_id uuid NOT NULL UNIQUE, revision_id uuid NOT NULL UNIQUE,
  request_id uuid NOT NULL UNIQUE REFERENCES public.erp_signature_evidence(request_id),
  client_id uuid NOT NULL REFERENCES public.erp_clients(id), site_id uuid, assigned_to uuid NOT NULL REFERENCES public.erp_staff(id),
  service_kind text NOT NULL CHECK (service_kind IN ('monthly','once')),
  retain_through date, created_at timestamptz NOT NULL DEFAULT now(), archived_at timestamptz,
  FOREIGN KEY (request_id, revision_id) REFERENCES public.erp_sign_requests(id,revision_id),
  FOREIGN KEY (revision_id, quote_id) REFERENCES public.erp_quote_revisions(id,quote_id),
  FOREIGN KEY (site_id,client_id) REFERENCES public.erp_sites(id,client_id)
);
CREATE TABLE public.erp_quote_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), request_id uuid NOT NULL REFERENCES public.erp_sign_requests(id),
  purpose text NOT NULL CHECK (purpose IN ('invitation','signed_customer','signed_company')),
  mode text NOT NULL CHECK (mode IN ('smtp','manual')),
  state text NOT NULL CHECK (state IN ('off','pending','sending','accepted','manual_done','failed','review')),
  message_id text UNIQUE, attempts integer NOT NULL DEFAULT 0, claimed_at timestamptz,
  result_at timestamptz, error_class text, UNIQUE(request_id,purpose)
);

CREATE TRIGGER erp_sign_request_identity BEFORE UPDATE ON public.erp_sign_requests FOR EACH ROW WHEN
 (ROW(OLD.quote_id,OLD.revision_id,OLD.approval_id,OLD.created_at,OLD.expires_at) IS DISTINCT FROM
  ROW(NEW.quote_id,NEW.revision_id,NEW.approval_id,NEW.created_at,NEW.expires_at)
  OR (OLD.state IN ('signed','declined','expired','revoked'))
  OR (OLD.state='open' AND NEW.state IN ('preparing','open')))
 EXECUTE FUNCTION public.erp_quote_immutable();
CREATE TRIGGER erp_sign_delivery_identity BEFORE UPDATE ON public.erp_quote_deliveries FOR EACH ROW WHEN
 (ROW(OLD.request_id,OLD.purpose,OLD.mode,OLD.message_id) IS DISTINCT FROM ROW(NEW.request_id,NEW.purpose,NEW.mode,NEW.message_id))
 EXECUTE FUNCTION public.erp_quote_immutable();
CREATE TRIGGER erp_approval_quote_target BEFORE UPDATE ON public.erp_approvals FOR EACH ROW
 WHEN (OLD.quote_revision_id IS DISTINCT FROM NEW.quote_revision_id OR (OLD.kind='quote_send' AND
 (OLD.snapshot IS DISTINCT FROM NEW.snapshot OR OLD.snapshot_total IS DISTINCT FROM NEW.snapshot_total OR OLD.target_version IS DISTINCT FROM NEW.target_version OR OLD.requested_by IS DISTINCT FROM NEW.requested_by OR OLD.assigned_to IS DISTINCT FROM NEW.assigned_to)))
 EXECUTE FUNCTION public.erp_quote_immutable();
CREATE TRIGGER erp_contract_identity BEFORE UPDATE ON public.erp_contracts FOR EACH ROW WHEN
 (ROW(OLD.quote_id,OLD.revision_id,OLD.request_id,OLD.client_id,OLD.site_id,OLD.service_kind)
 IS DISTINCT FROM ROW(NEW.quote_id,NEW.revision_id,NEW.request_id,NEW.client_id,NEW.site_id,NEW.service_kind))
 EXECUTE FUNCTION public.erp_quote_immutable();
CREATE INDEX erp_sign_expiry ON public.erp_sign_requests(expires_at) WHERE state IN ('open','preparing');
CREATE INDEX erp_sign_events_request ON public.erp_sign_events(request_id,at);
ALTER TABLE public.erp_sign_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.erp_sign_requests FROM PUBLIC,anon,authenticated;
CREATE TRIGGER sign_no_truncate BEFORE TRUNCATE ON public.erp_sign_requests FOR EACH STATEMENT EXECUTE FUNCTION public.erp_quote_immutable();
CREATE TRIGGER sign_preserve BEFORE DELETE ON public.erp_sign_requests FOR EACH ROW EXECUTE FUNCTION public.erp_quote_immutable();
ALTER TABLE public.erp_sign_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.erp_sign_events FROM PUBLIC,anon,authenticated;
CREATE TRIGGER sign_no_truncate BEFORE TRUNCATE ON public.erp_sign_events FOR EACH STATEMENT EXECUTE FUNCTION public.erp_quote_immutable();
CREATE TRIGGER sign_preserve BEFORE UPDATE OR DELETE ON public.erp_sign_events FOR EACH ROW EXECUTE FUNCTION public.erp_quote_immutable();
ALTER TABLE public.erp_signature_evidence ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.erp_signature_evidence FROM PUBLIC,anon,authenticated;
CREATE TRIGGER sign_no_truncate BEFORE TRUNCATE ON public.erp_signature_evidence FOR EACH STATEMENT EXECUTE FUNCTION public.erp_quote_immutable();
CREATE TRIGGER sign_preserve BEFORE UPDATE OR DELETE ON public.erp_signature_evidence FOR EACH ROW EXECUTE FUNCTION public.erp_quote_immutable();
ALTER TABLE public.erp_contracts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.erp_contracts FROM PUBLIC,anon,authenticated;
CREATE TRIGGER sign_no_truncate BEFORE TRUNCATE ON public.erp_contracts FOR EACH STATEMENT EXECUTE FUNCTION public.erp_quote_immutable();
CREATE TRIGGER sign_preserve BEFORE DELETE ON public.erp_contracts FOR EACH ROW EXECUTE FUNCTION public.erp_quote_immutable();
ALTER TABLE public.erp_quote_deliveries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.erp_quote_deliveries FROM PUBLIC,anon,authenticated;
CREATE TRIGGER sign_no_truncate BEFORE TRUNCATE ON public.erp_quote_deliveries FOR EACH STATEMENT EXECUTE FUNCTION public.erp_quote_immutable();
CREATE TRIGGER sign_preserve BEFORE DELETE ON public.erp_quote_deliveries FOR EACH ROW EXECUTE FUNCTION public.erp_quote_immutable();
DO $$ DECLARE t regclass; who text; priv text; BEGIN
 IF NOT EXISTS (SELECT FROM sign_before WHERE a=(SELECT count(*) FROM public.erp_approvals) AND r=(SELECT count(*) FROM public.erp_quote_revisions)
 AND f=(SELECT count(*) FROM public.erp_quote_files) AND o=(SELECT count(*) FROM public.erp_opportunities)) THEN RAISE EXCEPTION '기존 행 수가 바뀌었습니다'; END IF;
 FOREACH t IN ARRAY ARRAY['public.erp_sign_requests'::regclass,'public.erp_sign_events'::regclass,'public.erp_signature_evidence'::regclass,'public.erp_contracts'::regclass,'public.erp_quote_deliveries'::regclass,'public.erp_approvals'::regclass] LOOP
 IF NOT EXISTS(SELECT FROM pg_class WHERE oid=t AND relrowsecurity AND pg_get_userbyid(relowner)='simda_app') OR EXISTS(SELECT FROM pg_policy WHERE polrelid=t) THEN RAISE EXCEPTION '소유자·RLS 검사 실패 %',t; END IF;
 FOREACH who IN ARRAY ARRAY['anon','authenticated'] LOOP
 FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','REFERENCES','TRIGGER','TRUNCATE'] LOOP
 IF has_table_privilege(who,t,priv) THEN RAISE EXCEPTION '표 권한 검사 실패 %',t; END IF; END LOOP;
 FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','REFERENCES'] LOOP
 IF has_any_column_privilege(who,t,priv) THEN RAISE EXCEPTION '열 권한 검사 실패 %',t; END IF; END LOOP;
 END LOOP; END LOOP; END $$;
COMMIT;
