-- 볼타의 POST 접수 응답, 상태 대조에서 확인한 접수·미접수, 포인트 부족을 구분해 보존한다.
BEGIN;
DO $$ BEGIN
  IF current_user <> 'simda_app' THEN RAISE EXCEPTION 'simda_app 연결이 필요합니다'; END IF;
END; $$;
ALTER TABLE public.erp_bill_issue_attempts
  ADD COLUMN IF NOT EXISTS accepted_at timestamp with time zone,
  ADD COLUMN IF NOT EXISTS points_shortage boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS non_receipt_confirmed_at timestamp with time zone,
  ADD COLUMN IF NOT EXISTS post_acknowledged boolean NOT NULL DEFAULT false;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.erp_bill_issue_attempts'::regclass AND conname = 'erp_attempt_absence_proof') THEN
    ALTER TABLE public.erp_bill_issue_attempts ADD CONSTRAINT erp_attempt_absence_proof
      CHECK (non_receipt_confirmed_at IS NULL OR
        (state IN ('failed','withdrawn') AND NOT post_acknowledged AND accepted_at IS NULL AND issuance_key IS NULL AND nts_transaction_id IS NULL));
  END IF;
END; $$;
COMMIT;
