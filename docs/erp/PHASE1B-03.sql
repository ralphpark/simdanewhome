BEGIN;
DO $$ BEGIN
  IF current_user <> 'simda_app' THEN RAISE EXCEPTION 'simda_app 연결이 필요합니다'; END IF;
END; $$;
ALTER TABLE public.erp_bills ADD COLUMN IF NOT EXISTS memo text;
ALTER TABLE public.erp_approvals
  ADD COLUMN IF NOT EXISTS decision_via text NOT NULL DEFAULT 'web' CONSTRAINT erp_approval_decision_via CHECK (decision_via IN ('web','slack')),
  ADD COLUMN IF NOT EXISTS slack_recipient_id text,
  ADD COLUMN IF NOT EXISTS slack_delivery_error text;
-- 한 문서에서만 사용하는 최대 16줄을 순서가 있는 JSON 배열로 보존한다.
-- 기존 단일 품목과 이미 승인된 스냅숏은 같은 한 줄로 해석된다.
CREATE OR REPLACE FUNCTION public.erp_bill_line_tax(lines jsonb, supply bigint)
RETURNS bigint LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN lines IS NULL THEN (supply + 5) / 10
    ELSE (SELECT sum(round((line->>'supplyAmount')::numeric / 10))::bigint FROM jsonb_array_elements(lines) line) END;
$$;
CREATE OR REPLACE FUNCTION public.erp_bill_items_valid(lines jsonb, first_name text, supply bigint)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog AS $$
DECLARE line jsonb; amount numeric; total numeric := 0;
BEGIN
  IF jsonb_typeof(lines) <> 'array' THEN RETURN false; END IF;
  IF jsonb_array_length(lines) NOT BETWEEN 1 AND 16 OR first_name IS DISTINCT FROM (lines->0->>'name') THEN RETURN false; END IF;
  FOR line IN SELECT value FROM jsonb_array_elements(lines) LOOP
    IF jsonb_typeof(line) <> 'object' OR NOT (line ?& ARRAY['name','supplyAmount'])
      OR (line - 'name' - 'supplyAmount') <> '{}'::jsonb OR jsonb_typeof(line->'name') <> 'string'
      OR length(btrim(line->>'name')) NOT BETWEEN 1 AND 5000 OR jsonb_typeof(line->'supplyAmount') <> 'number'
    THEN RETURN false; END IF;
    amount := (line->>'supplyAmount')::numeric;
    IF amount <> trunc(amount) OR amount NOT BETWEEN 1 AND 9007199254740991 THEN RETURN false; END IF;
    total := total + amount;
  END LOOP;
  RETURN supply IS NOT NULL AND total = supply AND total <= 9007199254740991;
END; $$;
REVOKE ALL ON FUNCTION public.erp_bill_line_tax(jsonb,bigint), public.erp_bill_items_valid(jsonb,text,bigint) FROM PUBLIC, anon, authenticated;
ALTER TABLE public.erp_bills
  ADD COLUMN IF NOT EXISTS line_items jsonb;
ALTER TABLE public.erp_bills
  ADD COLUMN IF NOT EXISTS invoice_tax_amount bigint GENERATED ALWAYS AS
    (CASE WHEN tax_type = 'TAXABLE' THEN public.erp_bill_line_tax(line_items,supply_amount) END) STORED,
  ADD COLUMN IF NOT EXISTS invoice_total_amount bigint GENERATED ALWAYS AS
    (CASE tax_type WHEN 'TAX_FREE' THEN supply_amount WHEN 'TAXABLE' THEN supply_amount + public.erp_bill_line_tax(line_items,supply_amount) END) STORED;
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='public.erp_bills'::regclass AND conname='erp_bill_lines') THEN
    ALTER TABLE public.erp_bills ADD CONSTRAINT erp_bill_lines CHECK
      (line_items IS NULL OR public.erp_bill_items_valid(line_items,item_name,supply_amount));
  END IF;
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='public.erp_bills'::regclass AND conname='erp_bill_invoice_total') THEN
    ALTER TABLE public.erp_bills ADD CONSTRAINT erp_bill_invoice_total CHECK (invoice_total_amount <= 9007199254740991);
  END IF;
END; $$;
COMMIT;
