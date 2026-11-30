-- ERP 1C 묶음 2. PHASE1C-01 적용 후 simda_app으로 한 번 실행한다.
BEGIN;
DO $$ BEGIN
  IF current_user <> 'simda_app' THEN RAISE EXCEPTION 'simda_app 연결이 필요합니다'; END IF;
END $$;
SET LOCAL search_path TO public, pg_catalog;
ALTER TABLE public.erp_bills
  ADD COLUMN payment_history_checked_at timestamptz,
  ADD COLUMN payment_version bigint NOT NULL DEFAULT 1,
  ADD CONSTRAINT erp_bill_payment_version CHECK (payment_version > 0);
CREATE TABLE "erp_bank_payer_aliases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bank_alias" text NOT NULL,
	"client_id" uuid NOT NULL,
	"verified_by" uuid NOT NULL,
	"verified_at" timestamp with time zone DEFAULT now() NOT NULL,
	"disabled_at" timestamp with time zone,
	CONSTRAINT "erp_payer_alias_label" CHECK (length(trim(bank_alias)) BETWEEN 1 AND 60 AND length(regexp_replace(bank_alias,'[^0-9]','','g')) < 8),
	CONSTRAINT "erp_bank_payer_aliases_bank_alias_unique" UNIQUE("bank_alias")
);
ALTER TABLE "erp_bank_payer_aliases" ENABLE ROW LEVEL SECURITY;
CREATE TABLE "erp_bill_bank_matches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bank_id" uuid NOT NULL,
	"bill_id" uuid NOT NULL,
	"allocated_amount" bigint NOT NULL,
	"fee_won" bigint DEFAULT 0 NOT NULL,
	"origin" text DEFAULT 'match' NOT NULL,
	"origin_approval_id" uuid,
	"method" text NOT NULL,
	"evidence" text,
	"rule_version" text,
	"confirmed_by" uuid,
	"confirmed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"released_by" uuid,
	"released_at" timestamp with time zone,
	"release_reason" text,
	CONSTRAINT "erp_match_amount" CHECK (allocated_amount BETWEEN 1 AND 9007199254740991 AND fee_won BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "erp_match_origin" CHECK (origin IN ('match','deposit_bill') AND ((origin='deposit_bill')=(origin_approval_id IS NOT NULL))),
	CONSTRAINT "erp_match_method" CHECK ((method='manual' AND confirmed_by IS NOT NULL AND evidence IS NULL) OR (method='auto' AND confirmed_by IS NULL AND evidence IS NOT NULL AND evidence IN ('bill_number','verified_payer_alias') AND rule_version IS NOT NULL AND fee_won=0 AND origin='match')),
	CONSTRAINT "erp_match_release" CHECK ((released_at IS NULL AND released_by IS NULL AND release_reason IS NULL) OR (released_at>=confirmed_at AND released_at IS NOT NULL AND release_reason IS NOT NULL AND (released_by IS NOT NULL OR release_reason IN ('bill_rejected','bill_withdrawn','bill_failed'))))
);
ALTER TABLE "erp_bill_bank_matches" ENABLE ROW LEVEL SECURITY;
CREATE TABLE "erp_payment_settings" (
	"id" integer PRIMARY KEY NOT NULL,
	"start_on" date,
	"auto_enabled" boolean DEFAULT false NOT NULL,
	"fee_limit_won" bigint DEFAULT 1000 NOT NULL,
	"partner_phrases" text[] DEFAULT '{}' NOT NULL,
	"version" bigint DEFAULT 1 NOT NULL,
	CONSTRAINT "erp_payment_singleton" CHECK (id=1 AND version>0),
	CONSTRAINT "erp_payment_fee_limit" CHECK (fee_limit_won BETWEEN 0 AND 9007199254740991)
);
ALTER TABLE "erp_payment_settings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "erp_bank_payer_aliases" ADD CONSTRAINT "erp_bank_payer_aliases_client_id_erp_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."erp_clients"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "erp_bank_payer_aliases" ADD CONSTRAINT "erp_bank_payer_aliases_verified_by_erp_staff_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."erp_staff"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "erp_bill_bank_matches" ADD CONSTRAINT "erp_bill_bank_matches_bank_id_erp_bank_transactions_id_fk" FOREIGN KEY ("bank_id") REFERENCES "public"."erp_bank_transactions"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "erp_bill_bank_matches" ADD CONSTRAINT "erp_bill_bank_matches_bill_id_erp_bills_id_fk" FOREIGN KEY ("bill_id") REFERENCES "public"."erp_bills"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "erp_bill_bank_matches" ADD CONSTRAINT "erp_bill_bank_matches_confirmed_by_erp_staff_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."erp_staff"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "erp_bill_bank_matches" ADD CONSTRAINT "erp_bill_bank_matches_released_by_erp_staff_id_fk" FOREIGN KEY ("released_by") REFERENCES "public"."erp_staff"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "erp_bill_bank_matches" ADD CONSTRAINT "erp_bill_bank_matches_bill_id_origin_approval_id_erp_approvals_bill_id_id_fk" FOREIGN KEY ("bill_id","origin_approval_id") REFERENCES "public"."erp_approvals"("bill_id","id") ON DELETE no action ON UPDATE no action;
CREATE UNIQUE INDEX "erp_bank_pair_active" ON "erp_bill_bank_matches" USING btree ("bank_id","bill_id") WHERE released_at IS NULL;
CREATE INDEX "erp_bill_bank_active" ON "erp_bill_bank_matches" USING btree ("bill_id","bank_id") WHERE released_at IS NULL;
CREATE INDEX "erp_match_bill_history" ON "erp_bill_bank_matches" USING btree ("bill_id");
CREATE INDEX "erp_match_bank_history" ON "erp_bill_bank_matches" USING btree ("bank_id");
ALTER TABLE public.erp_bank_transactions
  ADD COLUMN auto_blocked boolean NOT NULL DEFAULT false,
  ADD COLUMN payer_alias_id uuid REFERENCES public.erp_bank_payer_aliases(id);
-- 묶음 1에서 대표가 충돌을 해소한 묶음은 안전하게 수동 검토 대상으로 유지한다.
UPDATE public.erp_bank_transactions t SET auto_blocked=true
WHERE EXISTS (SELECT 1 FROM public.erp_activity a WHERE a.entity='bank_import' AND a.entity_id=t.import_id
              AND a.action='import' AND a.note LIKE '원본 대조 후 별개로 확인한 행 %');
-- 은행 자료의 최초 시작일은 가져오기 순서로 정한다. 이후 과거 자료를 추가해도 소급하지 않는다.
LOCK TABLE public.erp_bank_imports IN SHARE ROW EXCLUSIVE MODE;
INSERT INTO public.erp_payment_settings(id,start_on)
VALUES (1,(SELECT period_from FROM public.erp_bank_imports ORDER BY confirmed_at,id LIMIT 1));
CREATE FUNCTION public.erp_set_payment_start() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE public.erp_payment_settings SET start_on=NEW.period_from,version=version+1 WHERE id=1 AND start_on IS NULL;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.erp_set_payment_start() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER erp_first_bank_coverage AFTER INSERT ON public.erp_bank_imports
FOR EACH ROW EXECUTE FUNCTION public.erp_set_payment_start();
REVOKE ALL ON TABLE public.erp_bank_payer_aliases, public.erp_payment_settings, public.erp_bill_bank_matches FROM PUBLIC, anon, authenticated;
DO $$
DECLARE t regclass; r text; p text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.erp_bank_payer_aliases'::regclass, 'public.erp_payment_settings'::regclass, 'public.erp_bill_bank_matches'::regclass] LOOP
    IF NOT EXISTS (SELECT FROM pg_class WHERE oid=t AND relrowsecurity AND pg_get_userbyid(relowner)='simda_app')
       OR EXISTS (SELECT FROM pg_policy WHERE polrelid=t) THEN
      RAISE EXCEPTION '은행 원장 소유자 또는 RLS 설정을 확인해 주세요: %', t;
    END IF;
    FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
      FOREACH p IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
        IF has_table_privilege(r,t,p) THEN RAISE EXCEPTION '은행 원장 접근 권한이 남았습니다: % %', t,r; END IF;
      END LOOP;
    END LOOP;
  END LOOP;
END $$;
COMMIT;
