-- ERP 1C 묶음 1. simda_app 연결에서 한 트랜잭션으로 적용한다.
BEGIN;
DO $$ BEGIN
  IF current_user <> 'simda_app' THEN RAISE EXCEPTION 'simda_app 연결이 필요합니다'; END IF;
END $$;
SET LOCAL search_path TO public, pg_catalog;
CREATE TABLE "erp_bank_imports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_alias" text NOT NULL,
	"origin" text NOT NULL,
	"input_kind" text NOT NULL,
	"source_label" text NOT NULL,
	"slack_file_id" text,
	"requires_owner_review" boolean NOT NULL,
	"source_sha256" text NOT NULL,
	"parser_version" text NOT NULL,
	"image_check" text,
	"submitted_by" uuid NOT NULL,
	"submitted_at" timestamp with time zone NOT NULL,
	"confirmed_by" uuid NOT NULL,
	"confirmed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"period_from" date NOT NULL,
	"period_to" date NOT NULL,
	"seen_count" integer NOT NULL,
	"inserted_count" integer NOT NULL,
	"duplicate_count" integer NOT NULL,
	"skipped_count" integer NOT NULL,
	"inserted_in_won" bigint NOT NULL,
	"inserted_out_won" bigint NOT NULL,
	CONSTRAINT "erp_bank_imports_account_alias_source_sha256_unique" UNIQUE("account_alias","source_sha256"),
	CONSTRAINT "erp_bank_imports_id_account_alias_unique" UNIQUE("id","account_alias"),
	CONSTRAINT "erp_bank_import_source" CHECK (account_alias IN ('주거래','기타') AND origin IN ('web','slack') AND input_kind IN ('sheet','csv','image','paste','sms') AND source_sha256 ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "erp_bank_image_check" CHECK ((input_kind = 'image') = (image_check IS NOT NULL) AND (image_check IS NULL OR image_check IN ('chain_ok','owner_original'))),
	CONSTRAINT "erp_bank_import_range" CHECK (period_from <= period_to AND submitted_at <= confirmed_at),
	CONSTRAINT "erp_bank_import_counts" CHECK (least(inserted_count,duplicate_count,skipped_count,inserted_in_won,inserted_out_won) >= 0 AND seen_count = inserted_count + duplicate_count + skipped_count)
);
ALTER TABLE "erp_bank_imports" ENABLE ROW LEVEL SECURITY;
CREATE TABLE "erp_bank_operations" (
	"request_key" uuid PRIMARY KEY NOT NULL,
	"staff_id" uuid,
	"action" text NOT NULL,
	"input_digest" text NOT NULL,
	"result_ids" uuid[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "erp_bank_operation_digest" CHECK (input_digest ~ '^[0-9a-f]{64}$')
);
ALTER TABLE "erp_bank_operations" ENABLE ROW LEVEL SECURITY;
CREATE TABLE "erp_bank_reviews" (
	"id" uuid PRIMARY KEY NOT NULL,
	"account_alias" text NOT NULL,
	"source_kind" text NOT NULL,
	"source_sha256" text NOT NULL,
	"parser_version" text NOT NULL,
	"input_digest" text NOT NULL,
	"submitted_by" uuid NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"snapshot" jsonb,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"decision_digest" text,
	"import_id" uuid,
	CONSTRAINT "erp_bank_review_source" CHECK (account_alias IN ('주거래','기타') AND source_kind IN ('xlsx','csv','paste') AND source_sha256 ~ '^[0-9a-f]{64}$' AND input_digest ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "erp_bank_review_state" CHECK ((status='pending' AND snapshot IS NOT NULL AND decided_by IS NULL AND decided_at IS NULL AND import_id IS NULL AND decision_digest IS NULL)
    OR (status IN ('approved','rejected') AND snapshot IS NULL AND decided_by IS NOT NULL AND decided_at IS NOT NULL
      AND ((status='approved') = (import_id IS NOT NULL)) AND ((status='approved') = (decision_digest IS NOT NULL))))
);
ALTER TABLE "erp_bank_reviews" ENABLE ROW LEVEL SECURITY;
CREATE TABLE "erp_bank_transactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"import_id" uuid NOT NULL,
	"account_alias" text NOT NULL,
	"source_row" integer NOT NULL,
	"traded_on" date NOT NULL,
	"traded_time" time(0),
	"time_precision" text NOT NULL,
	"direction" text NOT NULL,
	"amount" bigint NOT NULL,
	"balance_after" bigint,
	"party_label" text,
	"memo_masked" text,
	"key_kind" text NOT NULL,
	"base_key" text NOT NULL,
	"occurrence" integer DEFAULT 1 NOT NULL,
	"non_bill_reason" text,
	"version" bigint DEFAULT 1 NOT NULL,
	"voided_by" uuid,
	"voided_at" timestamp with time zone,
	"corrects_id" uuid,
	CONSTRAINT "erp_bank_transactions_import_id_source_row_unique" UNIQUE("import_id","source_row"),
	CONSTRAINT "erp_bank_row_amount" CHECK (direction IN ('in','out') AND amount BETWEEN 1 AND 9007199254740991 AND (balance_after IS NULL OR balance_after BETWEEN -9007199254740991 AND 9007199254740991)),
	CONSTRAINT "erp_bank_row_key" CHECK (key_kind IN ('bank_ref','composite','weak') AND base_key ~ '^[0-9a-f]{64}$' AND least(source_row,occurrence,version) > 0),
	CONSTRAINT "erp_bank_row_time" CHECK (time_precision IN ('day','minute','second') AND ((traded_time IS NULL) = (time_precision = 'day'))),
	CONSTRAINT "erp_bank_row_class" CHECK ((non_bill_reason IS NULL OR (direction='in' AND non_bill_reason IN ('internal','pg','loan','other','payple_withdrawal'))) AND ((voided_at IS NULL) = (voided_by IS NULL)))
);
ALTER TABLE "erp_bank_transactions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "erp_bank_imports" ADD CONSTRAINT "erp_bank_imports_submitted_by_erp_staff_id_fk" FOREIGN KEY ("submitted_by") REFERENCES "public"."erp_staff"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "erp_bank_imports" ADD CONSTRAINT "erp_bank_imports_confirmed_by_erp_staff_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."erp_staff"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "erp_bank_operations" ADD CONSTRAINT "erp_bank_operations_staff_id_erp_staff_id_fk" FOREIGN KEY ("staff_id") REFERENCES "public"."erp_staff"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "erp_bank_reviews" ADD CONSTRAINT "erp_bank_reviews_submitted_by_erp_staff_id_fk" FOREIGN KEY ("submitted_by") REFERENCES "public"."erp_staff"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "erp_bank_reviews" ADD CONSTRAINT "erp_bank_reviews_decided_by_erp_staff_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."erp_staff"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "erp_bank_reviews" ADD CONSTRAINT "erp_bank_reviews_import_id_erp_bank_imports_id_fk" FOREIGN KEY ("import_id") REFERENCES "public"."erp_bank_imports"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "erp_bank_transactions" ADD CONSTRAINT "erp_bank_transactions_voided_by_erp_staff_id_fk" FOREIGN KEY ("voided_by") REFERENCES "public"."erp_staff"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "erp_bank_transactions" ADD CONSTRAINT "erp_bank_transactions_import_id_account_alias_erp_bank_imports_id_account_alias_fk" FOREIGN KEY ("import_id","account_alias") REFERENCES "public"."erp_bank_imports"("id","account_alias") ON DELETE no action ON UPDATE no action;
ALTER TABLE "erp_bank_transactions" ADD CONSTRAINT "erp_bank_transactions_corrects_id_erp_bank_transactions_id_fk" FOREIGN KEY ("corrects_id") REFERENCES "public"."erp_bank_transactions"("id") ON DELETE no action ON UPDATE no action;
CREATE UNIQUE INDEX "erp_bank_review_pending_source" ON "erp_bank_reviews" USING btree ("account_alias","source_sha256") WHERE status = 'pending';
CREATE INDEX "erp_bank_review_queue" ON "erp_bank_reviews" USING btree ("status","submitted_at");
CREATE UNIQUE INDEX "erp_bank_active_key" ON "erp_bank_transactions" USING btree ("account_alias","base_key","occurrence") WHERE voided_at IS NULL;
CREATE INDEX "erp_bank_lookup" ON "erp_bank_transactions" USING btree ("account_alias","traded_on","direction","amount") WHERE voided_at IS NULL;
REVOKE ALL ON TABLE public.erp_bank_imports, public.erp_bank_transactions, public.erp_bank_operations, public.erp_bank_reviews
  FROM PUBLIC, anon, authenticated;
DO $$
DECLARE t regclass; r text; p text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.erp_bank_imports'::regclass,'public.erp_bank_transactions'::regclass,
                            'public.erp_bank_operations'::regclass,'public.erp_bank_reviews'::regclass] LOOP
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
