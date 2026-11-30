-- 묶음 1·2와 1B 결재 원장 적용 후, simda_app으로 한 번 실행.
BEGIN;
DO $$ BEGIN
  IF current_user <> 'simda_app' THEN RAISE EXCEPTION 'simda_app 연결이 필요합니다'; END IF;
END $$;
SET LOCAL search_path TO public, pg_catalog;

-- 대기 요청도 한 행이다. 조회 결과를 수신하면 같은 키에 결과를 한 번만 붙인다.
CREATE TABLE erp_payple_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), environment text NOT NULL CHECK(environment IN ('live','test')),
  merchant text NOT NULL CHECK(merchant='simda.me'), requested_at timestamptz NOT NULL DEFAULT now(),
  daily_on date, lease_until timestamptz, started_at timestamptz, observed_at timestamptz, result jsonb,
  daily_attempt integer, assessment text CHECK(assessment IN ('accepted','review','stale')),
  reviewed_by uuid REFERENCES erp_staff(id), reviewed_at timestamptz,
  CHECK ((daily_on IS NULL)=(daily_attempt IS NULL) AND daily_attempt BETWEEN 1 AND 3),
  CHECK ((reviewed_by IS NULL)=(reviewed_at IS NULL) AND (reviewed_at IS NULL OR assessment='accepted')),
  CHECK ((assessment IS NOT NULL)=(coalesce(result->'ok'='true'::jsonb,false))),
  CHECK (assessment IS DISTINCT FROM 'review' OR environment='live'),
  UNIQUE(environment,merchant,daily_on,daily_attempt),
  CHECK ((result IS NULL AND started_at IS NULL AND observed_at IS NULL) OR
    (result IS NOT NULL AND started_at IS NOT NULL AND observed_at IS NOT NULL AND jsonb_typeof(result)='object'
     AND result ?& ARRAY['startedAt','checkedAt','code','ok']
     AND ((result->'ok'='true'::jsonb AND result->>'code'='A0000'
       AND result ?& ARRAY['balance','settled','transferred','asOf']
       AND jsonb_typeof(result->'balance')='number' AND jsonb_typeof(result->'settled')='number'
       AND jsonb_typeof(result->'transferred')='number'
       AND (result->>'balance')::numeric=trunc((result->>'balance')::numeric)
       AND (result->>'settled')::numeric=trunc((result->>'settled')::numeric)
       AND (result->>'transferred')::numeric=trunc((result->>'transferred')::numeric)
       AND (result->>'balance')::numeric BETWEEN -9007199254740991 AND 9007199254740991
       AND (result->>'settled')::numeric BETWEEN 0 AND 9007199254740991
       AND (result->>'transferred')::numeric BETWEEN 0 AND 9007199254740991)
       OR (result->'ok'='false'::jsonb AND result->>'code'<>'A0000'
       AND NOT (result ?| ARRAY['balance','settled','transferred','asOf'])))))
);
CREATE UNIQUE INDEX erp_payple_one_open ON erp_payple_snapshots(environment,merchant) WHERE result IS NULL;
CREATE INDEX erp_payple_latest ON erp_payple_snapshots(environment,merchant,observed_at DESC);

CREATE TABLE erp_payple_settings (
  id integer PRIMARY KEY CHECK(id=1), threshold bigint CHECK(threshold BETWEEN 0 AND 9007199254740991),
  drop_won bigint NOT NULL DEFAULT 1000000 CHECK(drop_won BETWEEN 0 AND 9007199254740991),
  drop_percent integer NOT NULL DEFAULT 50 CHECK(drop_percent BETWEEN 0 AND 100),
  band text CHECK(band IN ('normal','warning','negative')), bank_field text CHECK(bank_field IN ('memo','party'))
);
INSERT INTO erp_payple_settings(id) VALUES(1);
CREATE TABLE erp_payple_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), snapshot_id uuid NOT NULL REFERENCES erp_payple_snapshots(id),
  staff_id uuid NOT NULL REFERENCES erp_staff(id), kind text NOT NULL CHECK(kind IN ('negative','warning','recovered','review')),
  sent_at timestamptz, cancelled_at timestamptz, UNIQUE(snapshot_id,staff_id,kind)
);
CREATE TABLE erp_payple_withdrawals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), environment text NOT NULL CHECK(environment IN ('live','test')),
  merchant text NOT NULL CHECK(merchant='simda.me'), account_alias text NOT NULL CHECK(account_alias='주거래'),
  amount bigint NOT NULL CHECK(amount BETWEEN 1 AND 9007199254740991),
  print_content text NOT NULL CHECK(print_content ~ '^심다[A-Z0-9]{4}$'), reason text NOT NULL CHECK(btrim(reason)<>''),
  version integer NOT NULL DEFAULT 1 CHECK(version>0),
  started_by uuid REFERENCES erp_staff(id), started_at timestamptz,
  manual_ref text, net_won bigint CHECK(net_won BETWEEN 1 AND 9007199254740991),
  completed_at timestamptz, recorded_by uuid REFERENCES erp_staff(id), recorded_at timestamptz,
  candidate_bank_id uuid UNIQUE REFERENCES erp_bank_transactions(id),
  bank_id uuid UNIQUE REFERENCES erp_bank_transactions(id), unlinked_at timestamptz,
  UNIQUE(environment,merchant,print_content), UNIQUE(environment,merchant,manual_ref),
  CHECK ((started_by IS NULL)=(started_at IS NULL)),
  CHECK (num_nonnulls(manual_ref,net_won,completed_at,recorded_by,recorded_at) IN (0,5)),
  CHECK (manual_ref IS NULL OR (started_at IS NOT NULL AND completed_at>=started_at AND completed_at<=recorded_at)),
  CHECK (candidate_bank_id IS NULL OR (bank_id IS NULL AND environment='live' AND manual_ref IS NOT NULL AND unlinked_at IS NULL)),
  CHECK (bank_id IS NULL OR (environment='live' AND manual_ref IS NOT NULL AND unlinked_at IS NULL))
);
ALTER TABLE erp_approvals
  ADD COLUMN withdrawal_id uuid REFERENCES erp_payple_withdrawals(id),
  ADD CONSTRAINT erp_approval_request_v2 CHECK (
    ((kind='tax_invoice_issue' AND bill_id IS NOT NULL AND withdrawal_id IS NULL)
      OR (kind='payple_withdrawal' AND bill_id IS NULL AND withdrawal_id IS NOT NULL))
    AND target_version>0 AND jsonb_typeof(snapshot)='object' AND snapshot_total BETWEEN 1 AND 9007199254740991);
ALTER TABLE erp_approvals ALTER COLUMN bill_id DROP NOT NULL, DROP CONSTRAINT erp_approval_request;
CREATE UNIQUE INDEX erp_withdrawal_active ON erp_approvals(withdrawal_id) WHERE state IN ('pending','approved','consumed');
CREATE FUNCTION erp_keep_withdrawal_target() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.withdrawal_id IS DISTINCT FROM NEW.withdrawal_id THEN RAISE EXCEPTION '결재 대상을 바꿀 수 없습니다'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION erp_keep_withdrawal_target() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER erp_keep_withdrawal_target BEFORE UPDATE OF withdrawal_id ON erp_approvals
  FOR EACH ROW EXECUTE FUNCTION erp_keep_withdrawal_target();

ALTER TABLE erp_payple_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE erp_payple_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE erp_payple_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE erp_payple_withdrawals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE erp_payple_snapshots,erp_payple_settings,erp_payple_alerts,erp_payple_withdrawals FROM PUBLIC,anon,authenticated;
DO $$
DECLARE t regclass; r text; p text;
BEGIN
  FOREACH t IN ARRAY ARRAY['erp_payple_snapshots'::regclass,'erp_payple_settings'::regclass,'erp_payple_alerts'::regclass,
    'erp_payple_withdrawals'::regclass,'erp_approvals'::regclass] LOOP
    IF NOT EXISTS(SELECT FROM pg_class WHERE oid=t AND relrowsecurity AND pg_get_userbyid(relowner)='simda_app')
       OR EXISTS(SELECT FROM pg_policy WHERE polrelid=t) THEN RAISE EXCEPTION '소유자·RLS 검사 실패: %',t; END IF;
    FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
      FOREACH p IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','REFERENCES','TRIGGER','TRUNCATE'] LOOP
        IF has_table_privilege(r,t,p) THEN RAISE EXCEPTION '클라이언트 권한 검사 실패: % %',t,r; END IF;
      END LOOP;
    END LOOP;
  END LOOP;
END $$;
COMMIT;
