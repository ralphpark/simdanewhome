BEGIN;
DO $$ BEGIN IF current_user <> 'simda_app' THEN RAISE EXCEPTION 'simda_app 필요'; END IF; END $$;
LOCK TABLE public.erp_staff, public.erp_quotes, public.erp_quote_revisions, public.erp_quote_files, public.erp_contracts IN SHARE ROW EXCLUSIVE MODE;
CREATE TEMP TABLE drive_before ON COMMIT DROP AS SELECT
 (SELECT count(*) FROM public.erp_staff) staff,(SELECT count(*) FROM public.erp_quotes) quotes,
 (SELECT count(*) FROM public.erp_quote_revisions) revisions,(SELECT count(*) FROM public.erp_quote_files) files,
 (SELECT count(*) FROM public.erp_contracts) contracts;

CREATE TABLE public.erp_drive_connections (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),staff_id uuid NOT NULL REFERENCES public.erp_staff(id),
 google_account_id text NOT NULL,email text NOT NULL,label text NOT NULL,audience text NOT NULL CHECK(audience IN ('private','team')),
 state text NOT NULL CHECK(state IN ('active','reconnect','folder','disconnected')),app_folder_id text,folder_id text,folder_name text,
 key_version integer,refresh_cipher bytea,iv bytea CHECK(octet_length(iv)=12),tag bytea CHECK(octet_length(tag)=16),
 disconnected_at timestamptz, revoke_result text CHECK(revoke_result IN ('revoked','unconfirmed')),created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(staff_id,google_account_id),CHECK(num_nonnulls(key_version,refresh_cipher,iv,tag) IN (0,4)),
 CHECK(state NOT IN ('active','folder') OR refresh_cipher IS NOT NULL),CHECK(state<>'active' OR folder_id IS NOT NULL),
 CHECK((state='disconnected')=(disconnected_at IS NOT NULL)), CHECK(state<>'disconnected' OR refresh_cipher IS NULL)
);
CREATE TABLE public.erp_drive_oauth_states (
 state_hash text PRIMARY KEY,staff_id uuid NOT NULL REFERENCES public.erp_staff(id),session_hash text NOT NULL,
 connection_id uuid REFERENCES public.erp_drive_connections(id),expires_at timestamptz NOT NULL,used_at timestamptz
);
CREATE INDEX erp_drive_oauth_expiry ON public.erp_drive_oauth_states(expires_at);
CREATE TABLE public.erp_drive_links (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),connection_id uuid NOT NULL REFERENCES public.erp_drive_connections(id),
 entity text NOT NULL CHECK(entity IN ('client','site','opportunity','quote','contract')),entity_id uuid NOT NULL,
 file_id text NOT NULL,name text NOT NULL,mime_type text NOT NULL,web_view_link text NOT NULL,
 created_by uuid NOT NULL REFERENCES public.erp_staff(id),created_at timestamptz NOT NULL DEFAULT now(),archived_at timestamptz,
 UNIQUE(connection_id,entity,entity_id,file_id)
);
CREATE INDEX erp_drive_link_target ON public.erp_drive_links(entity,entity_id);
CREATE TABLE public.erp_drive_destinations (
 revision_id uuid PRIMARY KEY REFERENCES public.erp_quote_revisions(id),connection_id uuid REFERENCES public.erp_drive_connections(id),
 folder_id text,folder_name text,staff_id uuid NOT NULL REFERENCES public.erp_staff(id),CHECK((connection_id IS NULL)=(folder_id IS NULL))
);
CREATE TABLE public.erp_drive_copies (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),document_id uuid NOT NULL REFERENCES public.erp_quote_files(id),
 connection_id uuid NOT NULL REFERENCES public.erp_drive_connections(id),folder_id text NOT NULL,sha256 text NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'),
 file_id text,state text NOT NULL CHECK(state IN ('pending','uploading','stored','review','paused')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),next_at timestamptz NOT NULL DEFAULT now(),checked_at timestamptz,error_class text,
 UNIQUE(document_id,connection_id,folder_id),UNIQUE(connection_id,file_id),CHECK(state NOT IN ('stored','uploading') OR file_id IS NOT NULL)
);
CREATE INDEX erp_drive_copy_due ON public.erp_drive_copies(next_at,id) WHERE state IN ('pending','uploading');
CREATE FUNCTION public.erp_drive_disable_staff() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
 UPDATE public.erp_drive_connections SET state='reconnect' WHERE staff_id=NEW.id AND state IN ('active','folder');
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.erp_drive_disable_staff() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER erp_drive_staff_disabled AFTER UPDATE OF active,archived_at ON public.erp_staff FOR EACH ROW
 WHEN (NOT NEW.active OR NEW.archived_at IS NOT NULL) EXECUTE FUNCTION public.erp_drive_disable_staff();
CREATE TRIGGER erp_drive_copy_identity BEFORE UPDATE ON public.erp_drive_copies FOR EACH ROW WHEN
 (ROW(OLD.document_id,OLD.connection_id,OLD.folder_id,OLD.sha256) IS DISTINCT FROM ROW(NEW.document_id,NEW.connection_id,NEW.folder_id,NEW.sha256)
 OR (OLD.file_id IS NOT NULL AND OLD.file_id IS DISTINCT FROM NEW.file_id) OR OLD.state='stored') EXECUTE FUNCTION public.erp_quote_immutable();
DO $$ DECLARE t regclass; who text; priv text; BEGIN
 IF NOT EXISTS(SELECT FROM drive_before WHERE staff=(SELECT count(*) FROM public.erp_staff) AND quotes=(SELECT count(*) FROM public.erp_quotes)
 AND revisions=(SELECT count(*) FROM public.erp_quote_revisions) AND files=(SELECT count(*) FROM public.erp_quote_files)
 AND contracts=(SELECT count(*) FROM public.erp_contracts)) THEN RAISE EXCEPTION '기존 행 수 변경'; END IF;
 IF NOT EXISTS(SELECT FROM pg_class WHERE oid='public.erp_staff'::regclass AND relrowsecurity AND pg_get_userbyid(relowner)='simda_app')
 OR EXISTS(SELECT FROM pg_policy WHERE polrelid='public.erp_staff'::regclass) THEN RAISE EXCEPTION '직원 표 소유자·RLS 검사 실패'; END IF;
 IF has_function_privilege('anon','public.erp_drive_disable_staff()','EXECUTE') OR has_function_privilege('authenticated','public.erp_drive_disable_staff()','EXECUTE')
 THEN RAISE EXCEPTION '드라이브 보호 함수 권한 검사 실패'; END IF;
 FOREACH t IN ARRAY ARRAY['public.erp_drive_connections'::regclass,'public.erp_drive_links'::regclass,'public.erp_drive_destinations'::regclass,
 'public.erp_drive_copies'::regclass,'public.erp_drive_oauth_states'::regclass] LOOP
 EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY',t);
 EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC,anon,authenticated',t);
 IF t <> 'public.erp_drive_oauth_states'::regclass THEN
 EXECUTE format('CREATE TRIGGER drive_keep BEFORE DELETE ON %s FOR EACH ROW EXECUTE FUNCTION public.erp_quote_immutable()',t);
 EXECUTE format('CREATE TRIGGER drive_keep_all BEFORE TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION public.erp_quote_immutable()',t);
 END IF;
 IF NOT EXISTS(SELECT FROM pg_class WHERE oid=t AND relrowsecurity AND pg_get_userbyid(relowner)='simda_app')
 OR EXISTS(SELECT FROM pg_policy WHERE polrelid=t) THEN RAISE EXCEPTION '소유자·RLS 검사 실패 %',t; END IF;
 FOREACH who IN ARRAY ARRAY['anon','authenticated'] LOOP
 FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','REFERENCES','TRIGGER','TRUNCATE'] LOOP
 IF has_table_privilege(who,t,priv) OR has_table_privilege(who,'public.erp_staff',priv) THEN RAISE EXCEPTION '표 권한 검사 실패 %',t; END IF; END LOOP;
 FOREACH priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','REFERENCES'] LOOP
 IF has_any_column_privilege(who,t,priv) OR has_any_column_privilege(who,'public.erp_staff',priv) THEN RAISE EXCEPTION '열 권한 검사 실패 %',t; END IF; END LOOP;
 END LOOP; END LOOP; END $$;
COMMIT;
