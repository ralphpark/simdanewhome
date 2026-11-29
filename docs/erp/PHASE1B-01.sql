-- 1B ①. simda 프로젝트에서 운영 담당자가 한 트랜잭션으로 실행합니다.
BEGIN;
DO $$ BEGIN
  IF current_user <> 'simda_app' THEN RAISE EXCEPTION 'simda_app 연결이 필요합니다'; END IF;
END; $$;
SET LOCAL search_path = public;
ALTER TABLE public.erp_sites ADD CONSTRAINT "erp_sites_id_client_unique" UNIQUE("id","client_id");
CREATE SEQUENCE "public"."erp_bill_number_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;
CREATE TABLE "erp_approvals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"bill_id" uuid NOT NULL,
	"requested_by" uuid NOT NULL,
	"assigned_to" uuid NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"request_key" uuid NOT NULL,
	"target_version" bigint NOT NULL,
	"snapshot" jsonb NOT NULL,
	"snapshot_total" bigint NOT NULL,
	"state" text NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"decision_reason" text,
	"closed_at" timestamp with time zone,
	"closed_reason" text,
	"slack_team_id" text,
	"slack_dm_channel" text,
	"slack_dm_ts" text,
	"slack_rendered_state" text,
	"slack_receipt_ts" text,
	CONSTRAINT "erp_approval_request_unique" UNIQUE("requested_by","request_key"),
	CONSTRAINT "erp_approval_target_unique" UNIQUE("bill_id","id"),
	CONSTRAINT "erp_approval_dm_unique" UNIQUE("slack_team_id","slack_dm_channel","slack_dm_ts"),
	CONSTRAINT "erp_approval_dm" CHECK (num_nonnulls(slack_team_id,slack_dm_channel,slack_dm_ts) IN (0,3)),
	CONSTRAINT "erp_approval_request" CHECK (kind = 'tax_invoice_issue' AND target_version > 0 AND jsonb_typeof(snapshot) = 'object' AND snapshot_total BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "erp_approval_state" CHECK (state IN ('pending','approved','rejected','closed','consumed')),
	CONSTRAINT "erp_approval_decision" CHECK ((decided_by IS NULL) = (decided_at IS NULL) AND (decided_by IS NULL OR decided_by = assigned_to)
    AND (state NOT IN ('approved','rejected','consumed') OR decided_by IS NOT NULL) AND (state <> 'pending' OR decided_by IS NULL)),
	CONSTRAINT "erp_approval_reason" CHECK ((state <> 'rejected' AND decided_by IS DISTINCT FROM requested_by) OR nullif(btrim(decision_reason),'') IS NOT NULL),
	CONSTRAINT "erp_approval_close" CHECK (state <> 'closed' OR (closed_at IS NOT NULL AND nullif(btrim(closed_reason),'') IS NOT NULL))
);
ALTER TABLE "erp_approvals" ENABLE ROW LEVEL SECURITY;
CREATE TABLE "erp_bill_issue_attempts" (
	"reference" text PRIMARY KEY NOT NULL,
	"bill_id" uuid NOT NULL,
	"approval_id" uuid,
	"origin" text NOT NULL,
	"environment" text,
	"started_at" timestamp with time zone NOT NULL,
	"last_checked_at" timestamp with time zone,
	"state" text NOT NULL,
	"issuance_key" text,
	"nts_transaction_id" text,
	"failure_reason" text,
	"ended_at" timestamp with time zone,
	CONSTRAINT "erp_bill_issue_attempts_approval_id_unique" UNIQUE("approval_id"),
	CONSTRAINT "erp_bill_issue_attempts_issuance_key_unique" UNIQUE("issuance_key"),
	CONSTRAINT "erp_bill_issue_attempts_nts_transaction_id_unique" UNIQUE("nts_transaction_id"),
	CONSTRAINT "erp_attempt_bill_ref_unique" UNIQUE("bill_id","reference"),
	CONSTRAINT "erp_attempt_reference" CHECK (btrim(reference) <> ''),
	CONSTRAINT "erp_attempt_origin" CHECK (origin IN ('erp','notion') AND ((origin = 'erp') = (approval_id IS NOT NULL))
    AND (origin <> 'erp' OR environment IS NOT NULL)),
	CONSTRAINT "erp_attempt_env" CHECK (environment IN ('test','live')),
	CONSTRAINT "erp_attempt_state" CHECK (state IN ('pending','completed','failed','review','withdrawn') AND (state <> 'withdrawn' OR origin = 'notion')
    AND (state IN ('completed','failed','withdrawn')) = (ended_at IS NOT NULL) AND (state = 'completed') = (nts_transaction_id IS NOT NULL)),
	CONSTRAINT "erp_attempt_error" CHECK (length(failure_reason) <= 2000)
);
ALTER TABLE "erp_bill_issue_attempts" ENABLE ROW LEVEL SECURITY;
CREATE TABLE "erp_bills" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source_id" text,
	"notion_edited_at" timestamp with time zone,
	"notion_customer_ids" uuid[],
	"notion_status" text,
	"notion_requested" boolean,
	"notion_invoiced" boolean,
	"notion_reference" text,
	"title" text,
	"bill_no" text DEFAULT 'ERP-' || nextval('public.erp_bill_number_seq'),
	"client_id" uuid,
	"site_id" uuid,
	"item_name" text,
	"industry" text,
	"supply_month" date,
	"written_on" date,
	"tax_type" text,
	"supply_amount" bigint,
	"tax_amount" bigint GENERATED ALWAYS AS (CASE WHEN tax_type = 'TAXABLE' THEN (supply_amount + 5) / 10 END) STORED,
	"total_amount" bigint GENERATED ALWAYS AS (CASE tax_type WHEN 'TAX_FREE' THEN supply_amount WHEN 'TAXABLE' THEN supply_amount + (supply_amount + 5) / 10 END) STORED,
	"status" text DEFAULT 'draft' NOT NULL,
	"content_version" bigint DEFAULT 1 NOT NULL,
	"bolta_reference" text,
	"bolta_key" text,
	"nts_transaction_id" text,
	"issue_error" text,
	"issued_at" timestamp with time zone,
	"last_checked_at" timestamp with time zone,
	"reviewed_by" uuid,
	"reviewed_at" timestamp with time zone,
	"review_reason" text,
	"created_by" uuid,
	"creation_key" uuid,
	"creation_input" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "erp_bills_source_id_unique" UNIQUE("source_id"),
	CONSTRAINT "erp_bills_bill_no_unique" UNIQUE("bill_no"),
	CONSTRAINT "erp_bills_bolta_reference_unique" UNIQUE("bolta_reference"),
	CONSTRAINT "erp_bills_bolta_key_unique" UNIQUE("bolta_key"),
	CONSTRAINT "erp_bills_nts_transaction_id_unique" UNIQUE("nts_transaction_id"),
	CONSTRAINT "erp_bill_creation_unique" UNIQUE("created_by","creation_key"),
	CONSTRAINT "erp_bill_site_client" CHECK (site_id IS NULL OR client_id IS NOT NULL),
	CONSTRAINT "erp_bill_amount" CHECK (supply_amount BETWEEN 1 AND 9007199254740991 AND total_amount <= 9007199254740991),
	CONSTRAINT "erp_bill_month" CHECK (extract(day FROM supply_month) = 1),
	CONSTRAINT "erp_bill_type" CHECK (tax_type IN ('TAXABLE','TAX_FREE') AND (tax_type <> 'TAX_FREE' OR tax_amount IS NULL)),
	CONSTRAINT "erp_bill_status" CHECK (status IN ('draft','requested','approved','issuing','issued','failed','cancelled','review')),
	CONSTRAINT "erp_bill_version" CHECK (content_version > 0),
	CONSTRAINT "erp_bill_proof" CHECK ((status = 'issued') = (nts_transaction_id IS NOT NULL) AND (issued_at IS NULL OR status = 'issued')
    AND (bolta_key IS NULL OR btrim(bolta_key) <> '') AND (nts_transaction_id IS NULL OR btrim(nts_transaction_id) <> '')),
	CONSTRAINT "erp_bill_import_review" CHECK (status <> 'review' OR source_id IS NOT NULL),
	CONSTRAINT "erp_bill_issue_ref" CHECK (status <> 'issuing' OR bolta_reference IS NOT NULL),
	CONSTRAINT "erp_bill_request_fields" CHECK (status NOT IN ('requested','approved') OR (client_id IS NOT NULL AND supply_month IS NOT NULL
    AND written_on IS NOT NULL AND tax_type IS NOT NULL AND supply_amount IS NOT NULL AND nullif(btrim(item_name),'') IS NOT NULL)),
	CONSTRAINT "erp_bill_creation" CHECK (source_id IS NOT NULL OR (created_by IS NOT NULL AND creation_key IS NOT NULL
    AND creation_input IS NOT NULL AND bill_no IS NOT NULL AND nullif(btrim(title),'') IS NOT NULL)),
	CONSTRAINT "erp_bill_input_object" CHECK (jsonb_typeof(creation_input) = 'object'),
	CONSTRAINT "erp_bill_error" CHECK (length(issue_error) <= 2000)
);
ALTER TABLE "erp_bills" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "erp_approvals" ADD CONSTRAINT "erp_approvals_bill_id_erp_bills_id_fk" FOREIGN KEY ("bill_id") REFERENCES "public"."erp_bills"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "erp_approvals" ADD CONSTRAINT "erp_approvals_requested_by_erp_staff_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."erp_staff"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "erp_approvals" ADD CONSTRAINT "erp_approvals_assigned_to_erp_staff_id_fk" FOREIGN KEY ("assigned_to") REFERENCES "public"."erp_staff"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "erp_approvals" ADD CONSTRAINT "erp_approvals_decided_by_erp_staff_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."erp_staff"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "erp_bill_issue_attempts" ADD CONSTRAINT "erp_bill_issue_attempts_bill_id_erp_bills_id_fk" FOREIGN KEY ("bill_id") REFERENCES "public"."erp_bills"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "erp_bill_issue_attempts" ADD CONSTRAINT "erp_attempt_approval_fk" FOREIGN KEY ("bill_id","approval_id") REFERENCES "public"."erp_approvals"("bill_id","id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "erp_bills" ADD CONSTRAINT "erp_bills_client_id_erp_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."erp_clients"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "erp_bills" ADD CONSTRAINT "erp_bills_reviewed_by_erp_staff_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."erp_staff"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "erp_bills" ADD CONSTRAINT "erp_bills_created_by_erp_staff_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."erp_staff"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "erp_bills" ADD CONSTRAINT "erp_bill_site_client_fk" FOREIGN KEY ("site_id","client_id") REFERENCES "public"."erp_sites"("id","client_id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "erp_bills" ADD CONSTRAINT "erp_bill_current_attempt_fk" FOREIGN KEY ("id","bolta_reference") REFERENCES "public"."erp_bill_issue_attempts"("bill_id","reference") ON DELETE no action ON UPDATE no action;
CREATE UNIQUE INDEX "erp_approvals_one_active" ON "erp_approvals" USING btree ("kind","bill_id") WHERE state IN ('pending','approved');
CREATE INDEX "erp_approval_inbox_idx" ON "erp_approvals" USING btree ("assigned_to","state","requested_at","id");
CREATE UNIQUE INDEX "erp_bill_attempt_one_open" ON "erp_bill_issue_attempts" USING btree ("bill_id") WHERE state IN ('pending','review');
CREATE INDEX "erp_bills_queue_idx" ON "erp_bills" USING btree ("status","last_checked_at" NULLS FIRST,"updated_at","id") WHERE status IN ('approved','issuing');
CREATE INDEX "erp_bills_date_idx" ON "erp_bills" USING btree ("written_on" DESC NULLS LAST,"id");
CREATE INDEX "erp_bills_client_date_idx" ON "erp_bills" USING btree ("client_id","written_on" DESC NULLS LAST);
CREATE INDEX "erp_bills_issued_month_idx" ON "erp_bills" USING btree ("client_id","supply_month") WHERE status = 'issued';

-- Drizzle에서 표현하지 않는 순환 FK 지연 검사, 시퀀스 소유, 결재 원본 보호와 접근권한.
ALTER TABLE public.erp_bills ALTER CONSTRAINT erp_bill_current_attempt_fk DEFERRABLE INITIALLY DEFERRED;
ALTER SEQUENCE public.erp_bill_number_seq OWNED BY public.erp_bills.bill_no;
CREATE FUNCTION public.erp_keep_approval_request() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.kind, NEW.bill_id, NEW.requested_by, NEW.assigned_to, NEW.requested_at,
         NEW.request_key, NEW.target_version, NEW.snapshot, NEW.snapshot_total)
     IS DISTINCT FROM
     ROW(OLD.kind, OLD.bill_id, OLD.requested_by, OLD.assigned_to, OLD.requested_at,
         OLD.request_key, OLD.target_version, OLD.snapshot, OLD.snapshot_total)
  THEN RAISE EXCEPTION '승인 요청 원본을 변경할 수 없습니다';
  END IF;
  IF OLD.decided_at IS NOT NULL AND
     ROW(NEW.decided_by, NEW.decided_at, NEW.decision_reason) IS DISTINCT FROM
     ROW(OLD.decided_by, OLD.decided_at, OLD.decision_reason)
  THEN RAISE EXCEPTION '기록된 승인 결정을 변경할 수 없습니다';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.erp_keep_approval_request() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER erp_keep_approval_request BEFORE UPDATE ON public.erp_approvals
  FOR EACH ROW EXECUTE FUNCTION public.erp_keep_approval_request();

REVOKE ALL ON TABLE public.erp_bills, public.erp_approvals, public.erp_bill_issue_attempts FROM PUBLIC, anon, authenticated;
REVOKE ALL ON SEQUENCE public.erp_bill_number_seq FROM PUBLIC, anon, authenticated;
DO $$
DECLARE t regclass; grantee text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.erp_bills'::regclass, 'public.erp_approvals'::regclass, 'public.erp_bill_issue_attempts'::regclass] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid=t AND relrowsecurity AND pg_get_userbyid(relowner)=current_user)
       OR EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=t) THEN RAISE EXCEPTION '청구 표 소유자와 RLS를 확인해 주세요'; END IF;
    FOREACH grantee IN ARRAY ARRAY['anon','authenticated'] LOOP
      IF has_table_privilege(grantee,t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR has_sequence_privilege(grantee,'public.erp_bill_number_seq','SELECT,USAGE,UPDATE')
      THEN RAISE EXCEPTION '클라이언트 역할에 남은 권한을 확인해 주세요'; END IF;
    END LOOP;
  END LOOP;
END; $$;
COMMIT;
