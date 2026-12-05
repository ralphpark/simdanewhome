-- 01 → 02 → 03 뒤, simda_app에서 전체를 한 거래로 실행한다.
BEGIN;
DO $$ BEGIN
 IF current_user <> 'simda_app' THEN RAISE EXCEPTION 'simda_app 연결 필요'; END IF;
 PERFORM 'public.erp_visit_reports'::regclass;
END $$;
LOCK TABLE public.erp_bills,public.erp_visits,public.erp_contract_bills,public.erp_activity IN SHARE ROW EXCLUSIVE MODE;
CREATE TEMP VIEW extras_sources AS
 SELECT 'bill' src,id::text k,sha256(convert_to(to_jsonb(r)::text,'UTF8')) h FROM public.erp_bills r
 UNION ALL SELECT 'visit',id::text,sha256(convert_to(to_jsonb(r)::text,'UTF8')) FROM public.erp_visits r
 UNION ALL SELECT 'link',bill_id::text,sha256(convert_to(to_jsonb(r)::text,'UTF8')) FROM public.erp_contract_bills r
 UNION ALL SELECT 'activity',id::text,sha256(convert_to(to_jsonb(r)::text,'UTF8')) FROM public.erp_activity r;
CREATE TEMP TABLE extras_before ON COMMIT DROP AS TABLE extras_sources;

CREATE TABLE public.erp_visit_extras (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),visit_id uuid NOT NULL REFERENCES public.erp_visits(id),
 asset_id uuid REFERENCES public.erp_site_assets(id), item text NOT NULL CHECK(btrim(item)<>''), quantity integer NOT NULL CHECK(quantity>0),
 unit_supply bigint NOT NULL CHECK(unit_supply BETWEEN 1 AND 9007199254740991),
 tax_type text NOT NULL CHECK(tax_type IN ('TAXABLE','TAX_FREE')), basis text NOT NULL CHECK(btrim(basis)<>''),
 target_month date CHECK(extract(day FROM target_month)=1),batch_version integer NOT NULL CHECK(batch_version>0),
 proxy_reason text,confirmed_label text,confirmed_by uuid REFERENCES public.erp_staff(id),confirmed_at timestamptz,owner_by uuid REFERENCES public.erp_staff(id),owner_at timestamptz,owner_reason text,
 hold_reason text,bill_id uuid REFERENCES public.erp_bills(id),bill_line_no integer CHECK(bill_line_no BETWEEN 1 AND 16),billed_line jsonb,
 allocated_at timestamptz,bill_version bigint CHECK(bill_version>0),resolution_key uuid,resolution_hash text,resolution_by uuid REFERENCES public.erp_staff(id),resolution_reason text,
 corrects_id uuid REFERENCES public.erp_visit_extras(id),correction_reason text,creation_key uuid NOT NULL UNIQUE,input_hash text NOT NULL,
 created_by uuid NOT NULL REFERENCES public.erp_staff(id),created_at timestamptz NOT NULL DEFAULT now(),archived_at timestamptz,
 CHECK(quantity::numeric*unit_supply+CASE WHEN tax_type='TAXABLE' THEN round(quantity::numeric*unit_supply/10) ELSE 0 END<=9007199254740991),
 CHECK(num_nonnulls(confirmed_by,confirmed_at,target_month) IN (0,3) AND num_nonnulls(owner_by,owner_at,owner_reason) IN (0,3)),
 CHECK(proxy_reason IS NULL OR (confirmed_at IS NOT NULL AND btrim(proxy_reason)<>'')),
 CHECK(owner_at IS NULL OR (confirmed_at IS NOT NULL AND btrim(owner_reason)<>'')),
 CHECK(num_nonnulls(bill_id,bill_line_no,billed_line,allocated_at,bill_version) IN (0,5)),
 CHECK(bill_id IS NULL OR (confirmed_at IS NOT NULL AND archived_at IS NULL AND hold_reason IS NULL)),
 CHECK(num_nonnulls(resolution_key,resolution_hash,resolution_by,resolution_reason) IN (0,4) AND (resolution_key IS NULL OR bill_id IS NOT NULL)),
 CHECK((corrects_id IS NULL)=(correction_reason IS NULL) AND corrects_id IS DISTINCT FROM id),
 UNIQUE(bill_id,bill_line_no)
);
CREATE INDEX erp_visit_extras_due ON public.erp_visit_extras(target_month,visit_id,id) WHERE confirmed_at IS NOT NULL AND bill_id IS NULL AND archived_at IS NULL;
CREATE INDEX erp_visit_extras_visit ON public.erp_visit_extras(visit_id,id);
CREATE UNIQUE INDEX erp_extra_one_correction ON public.erp_visit_extras(corrects_id) WHERE archived_at IS NULL;
CREATE TRIGGER extra_fixed BEFORE UPDATE ON public.erp_visit_extras FOR EACH ROW WHEN
 (OLD.bill_id IS NOT NULL OR ROW(OLD.id,OLD.visit_id,OLD.creation_key,OLD.created_at,OLD.created_by,OLD.input_hash,OLD.corrects_id,OLD.correction_reason)
 IS DISTINCT FROM ROW(NEW.id,NEW.visit_id,NEW.creation_key,NEW.created_at,NEW.created_by,NEW.input_hash,NEW.corrects_id,NEW.correction_reason))
 EXECUTE FUNCTION public.erp_field_record_immutable();
CREATE TRIGGER keep_rows BEFORE DELETE ON public.erp_visit_extras FOR EACH ROW EXECUTE FUNCTION public.erp_field_record_immutable();
CREATE TRIGGER keep_all BEFORE TRUNCATE ON public.erp_visit_extras FOR EACH STATEMENT EXECUTE FUNCTION public.erp_field_record_immutable();

CREATE FUNCTION public.erp_keep_extra_bill_lines() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
 IF EXISTS(SELECT FROM public.erp_visit_extras e WHERE e.bill_id=OLD.id AND (
   ROW(NEW.client_id,NEW.site_id,NEW.supply_month,NEW.tax_type) IS DISTINCT FROM
   ROW(OLD.client_id,OLD.site_id,OLD.supply_month,OLD.tax_type)
   OR (NEW.written_on IS DISTINCT FROM OLD.written_on AND (NEW.written_on IS NULL OR date_trunc('month',NEW.written_on)::date IS DISTINCT FROM OLD.supply_month))
   OR (coalesce(NEW.line_items,jsonb_build_array(jsonb_build_object('name',NEW.item_name,'supplyAmount',NEW.supply_amount)))
      -> (e.bill_line_no-1)) IS DISTINCT FROM e.billed_line)) THEN
  RAISE EXCEPTION '방문에 배부된 청구 품목과 공급 정보를 유지해 주세요.' USING ERRCODE='23514',CONSTRAINT='erp_extra_bill_fixed';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER extra_bill_lines BEFORE UPDATE OF line_items,item_name,supply_amount,client_id,site_id,supply_month,tax_type,written_on ON public.erp_bills
 FOR EACH ROW EXECUTE FUNCTION public.erp_keep_extra_bill_lines();
CREATE FUNCTION public.erp_check_extra_source() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE v public.erp_visits%ROWTYPE; b public.erp_bills%ROWTYPE;
BEGIN
 SELECT * INTO STRICT v FROM public.erp_visits WHERE id=NEW.visit_id;
 IF NEW.asset_id IS NOT NULL AND NOT EXISTS(SELECT FROM public.erp_site_assets WHERE id=NEW.asset_id AND site_id=v.site_id) THEN RAISE EXCEPTION '현장 관리 대상을 확인해 주세요' USING ERRCODE='23514',CONSTRAINT='erp_check_extra_source'; END IF;
 IF NEW.corrects_id IS NOT NULL AND NOT EXISTS(SELECT FROM public.erp_visit_extras orig JOIN public.erp_bills old_bill ON old_bill.id=orig.bill_id
    WHERE orig.id=NEW.corrects_id AND orig.visit_id=NEW.visit_id AND old_bill.status='cancelled') THEN RAISE EXCEPTION '취소한 원 청구를 확인해 주세요' USING ERRCODE='23514',CONSTRAINT='erp_check_extra_source'; END IF;
 IF NEW.confirmed_at IS NOT NULL AND (v.state<>'done' OR (NEW.confirmed_by<>v.assigned_to AND NEW.proxy_reason IS NULL) OR NEW.target_month IS DISTINCT FROM (date_trunc('month',v.actual_on)+interval '1 month')::date)
 THEN RAISE EXCEPTION '완료일·담당·목표 공급월을 확인해 주세요' USING ERRCODE='23514',CONSTRAINT='erp_check_extra_source'; END IF;
 IF NEW.confirmed_at IS NOT NULL AND NEW.confirmed_by<>v.assigned_to AND
    (TG_OP='INSERT' OR ROW(NEW.confirmed_at,NEW.confirmed_by,NEW.proxy_reason) IS DISTINCT FROM ROW(OLD.confirmed_at,OLD.confirmed_by,OLD.proxy_reason))
    AND NOT EXISTS(SELECT FROM public.erp_staff o,public.erp_staff a WHERE o.id=NEW.confirmed_by AND o.role='owner'
      AND o.active AND o.archived_at IS NULL AND a.id=v.assigned_to AND (NOT a.active OR a.archived_at IS NOT NULL))
 THEN RAISE EXCEPTION '비활성 담당 확인 대행 자격을 확인해 주세요' USING ERRCODE='23514',CONSTRAINT='erp_check_extra_source'; END IF;
 IF NEW.bill_id IS NOT NULL THEN
  SELECT * INTO STRICT b FROM public.erp_bills WHERE id=NEW.bill_id FOR UPDATE;
  IF b.client_id IS DISTINCT FROM v.client_id OR b.site_id IS DISTINCT FROM v.site_id OR b.tax_type IS DISTINCT FROM NEW.tax_type
     OR b.content_version<>NEW.bill_version OR (coalesce(b.line_items,jsonb_build_array(jsonb_build_object('name',b.item_name,'supplyAmount',b.supply_amount))) -> (NEW.bill_line_no-1)) IS DISTINCT FROM NEW.billed_line
     OR (NEW.billed_line->>'supplyAmount')::numeric IS DISTINCT FROM NEW.quantity::numeric*NEW.unit_supply THEN RAISE EXCEPTION '청구 줄과 방문 원본이 다릅니다' USING ERRCODE='23514',CONSTRAINT='erp_check_extra_source'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER extra_source BEFORE INSERT OR UPDATE ON public.erp_visit_extras FOR EACH ROW EXECUTE FUNCTION public.erp_check_extra_source();
REVOKE ALL ON FUNCTION public.erp_keep_extra_bill_lines(),public.erp_check_extra_source() FROM PUBLIC,anon,authenticated;
ALTER TABLE public.erp_activity ADD CONSTRAINT erp_activity_visit_extra CHECK(entity<>'visit_extra' OR
 (via IS NULL AND (staff_id IS NOT NULL OR (action='update' AND coalesce(note,'') LIKE '자동 처리 · %')) AND action IN ('create','update','read') AND (action='read' OR entity_id IS NOT NULL))) NOT VALID;
ALTER TABLE public.erp_activity VALIDATE CONSTRAINT erp_activity_visit_extra;
ALTER TABLE public.erp_visit_extras ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.erp_visit_extras FROM PUBLIC,anon,authenticated;
DO $$ DECLARE t regclass; who text; BEGIN
 IF EXISTS ((TABLE extras_before EXCEPT ALL TABLE extras_sources) UNION ALL (TABLE extras_sources EXCEPT ALL TABLE extras_before))
 OR EXISTS(SELECT FROM public.erp_visit_extras) THEN RAISE EXCEPTION '기존 업무 행 대조 실패'; END IF;
 FOREACH t IN ARRAY ARRAY['public.erp_visit_extras'::regclass,'public.erp_bills'::regclass,'public.erp_activity'::regclass] LOOP
 IF NOT EXISTS(SELECT FROM pg_class WHERE oid=t AND relrowsecurity AND pg_get_userbyid(relowner)='simda_app') OR EXISTS(SELECT FROM pg_policy WHERE polrelid=t) THEN RAISE EXCEPTION '소유자·RLS 확인 %',t; END IF;
 FOREACH who IN ARRAY ARRAY['anon','authenticated'] LOOP
 IF has_table_privilege(who,t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR has_any_column_privilege(who,t,'SELECT,INSERT,UPDATE,REFERENCES')
 THEN RAISE EXCEPTION '표·열 권한 확인 %',t; END IF;
 END LOOP; END LOOP;
END $$;
DROP VIEW extras_sources;
COMMIT;
