import type { Pool, PoolClient } from "pg";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  type Authority,
  type Authorization,
  checkResource,
  digest,
  type Exchange,
  grantScopes,
  OAuthError,
  proof,
  randomToken,
  readScope,
  resource,
  scopes,
} from "./oauth";

export type Access = Pick<
  McpAccess,
  | "beginConsent"
  | "consumeConsent"
  | "activity"
  | "issue"
  | "exchange"
  | "authenticate"
  | "limit"
  | "record"
  | "list"
  | "revoke"
>;
export class McpAccess {
  constructor(private pool: Pool, private secret: string) {}

  private async transaction<T>(work: (tx: PoolClient) => Promise<T>) {
    const tx = await this.pool.connect();
    try {
      await tx.query("BEGIN");
      const result = await work(tx);
      await tx.query("COMMIT");
      return result;
    } catch (error) {
      await tx.query("ROLLBACK");
      throw error;
    } finally {
      tx.release();
    }
  }

  private async cleanup(db: Pool | PoolClient) {
    await db.query(
      `WITH old_buckets AS (DELETE FROM erp_mcp_rate_buckets WHERE starts_at<now()-interval '2 days'),
      old_access AS (DELETE FROM erp_mcp_tokens WHERE kind='access' AND expires_at<=now()),
      old_refresh AS (DELETE FROM erp_mcp_tokens t USING erp_mcp_connections g WHERE g.id=t.connection_id
        AND t.kind='refresh' AND g.expires_at<=now()),
      old_codes AS (DELETE FROM erp_mcp_codes WHERE expires_at<now()-interval '90 days')
      DELETE FROM erp_mcp_consent_nonces WHERE expires_at<=now()`,
    );
  }

  async beginConsent(nonce: string) {
    await this.cleanup(this.pool);
    await this.pool.query("INSERT INTO erp_mcp_consent_nonces(nonce_hash) VALUES ($1)", [digest(nonce)]);
  }

  async consumeConsent(nonce: string) {
    const { rowCount } = await this.pool.query(
      "DELETE FROM erp_mcp_consent_nonces WHERE nonce_hash=$1 AND expires_at>now()",
      [digest(nonce)],
    );
    return rowCount === 1;
  }

  async activity(staffId: string) {
    const { rows } = await this.pool.query(
      `SELECT s.name AS "staffName",a.created_at AS "at",a.action,a.mcp_tool_name AS tool,
      a.mcp_result_count AS count FROM erp_activity a JOIN erp_staff s ON s.id=a.staff_id
      JOIN erp_staff actor ON actor.id=$1 AND actor.active WHERE a.via='mcp' AND (actor.role='owner' OR s.id=actor.id)
      ORDER BY a.created_at DESC,a.id DESC LIMIT 20`,
      [staffId],
    );
    return rows;
  }

  async issue(v: Authorization, staffId: string, approved: string[], nonce: string) {
    const code = randomToken();
    await this.transaction(async (tx) => {
      const { rows: [staff] } = await tx.query("SELECT role FROM erp_staff WHERE id=$1 AND active FOR SHARE", [
        staffId,
      ]);
      if (!staff) throw new OAuthError(403, "access_denied");
      const allowed = grantScopes(staff.role, scopes(v.scope), approved);
      if (!allowed.includes(readScope)) throw new OAuthError(403, "access_denied");
      const { rows: [grant] } = await tx.query(
        `INSERT INTO erp_mcp_connections
        (staff_id,client_id,resource,scopes,expires_at,consent_hash) VALUES ($1,$2,$3,$4,now()+interval '90 days',$5)
        ON CONFLICT (consent_hash) DO NOTHING RETURNING id`,
        [staffId, v.client_id, resource, allowed, digest(nonce)],
      );
      if (!grant) throw new OAuthError(400, "invalid_request");
      await tx.query(
        `INSERT INTO erp_mcp_codes(code_hash,connection_id,redirect_uri,s256_challenge,expires_at)
        VALUES ($1,$2,$3,$4,now()+interval '60 seconds')`,
        [digest(code), grant.id, v.redirect_uri, v.code_challenge],
      );
      await this.audit(tx, staffId, "oauth_consent_granted", null);
    });
    return code;
  }

  async exchange(v: Exchange) {
    checkResource(v.resource);
    const isCode = v.grant_type === "authorization_code";
    const hash = digest(isCode ? v.code : v.refresh_token);
    const result = await this.transaction(async (tx) => {
      // Staff then grant is also the lock order of the staff revocation trigger.
      const credential = isCode ? "erp_mcp_codes" : "erp_mcp_tokens";
      const key = isCode ? "code_hash" : "token_hash";
      const { rows: [staff] } = await tx.query(
        `SELECT s.id,s.role,g.id AS grant_id FROM erp_staff s
        JOIN erp_mcp_connections g ON g.staff_id=s.id JOIN ${credential} c ON c.connection_id=g.id
        WHERE c.${key}=$1 AND g.client_id=$2 AND s.active FOR SHARE OF s`,
        [hash, v.client_id],
      );
      if (!staff) return null;
      const { rows: [g] } = await tx.query(
        `SELECT id,scopes,expires_at FROM erp_mcp_connections
        WHERE id=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp() AND resource=$2 FOR UPDATE`,
        [staff.grant_id, resource],
      );
      if (!g) return null;
      const { rows: [token] } = await tx.query(
        `SELECT *, expires_at>clock_timestamp() AS fresh FROM ${credential}
        WHERE ${key}=$1 AND connection_id=$2 FOR UPDATE`,
        [hash, g.id],
      );
      if (!token) return null;
      if (!isCode && (token.kind !== "refresh" || token.resource !== resource)) return null;
      if (token.used_at || token.consumed_at) {
        await tx.query("UPDATE erp_mcp_connections SET revoked_at=now() WHERE id=$1", [g.id]);
        await this.audit(tx, staff.id, "oauth_reuse_revoked", null);
        return null;
      }
      if (
        isCode && (token.redirect_uri !== v.redirect_uri ||
          !timingSafeEqual(Buffer.from(token.s256_challenge), Buffer.from(proof(v.code_verifier))))
      ) return null;
      if (!token.fresh) return null;
      if (!isCode) {
        if (!await this.limit("refresh", g.id, tx)) return "limited";
        await this.cleanup(tx);
      }
      const allowed = grantScopes(staff.role, g.scopes, token.scopes ?? g.scopes);
      let granted = allowed;
      if (!isCode && v.scope !== undefined) {
        try {
          granted = scopes(v.scope);
        } catch (error) {
          if (error instanceof OAuthError && error.code === "invalid_scope") return "invalid_scope";
          throw error;
        }
        if (granted.some((scope) => !allowed.includes(scope))) return "invalid_scope";
      }
      await tx.query(`UPDATE ${credential} SET ${isCode ? "used_at" : "consumed_at"}=now() WHERE ${key}=$1`, [
        hash,
      ]);
      const access = randomToken(), refresh = randomToken();
      const { rows: issued } = await tx.query(
        `INSERT INTO erp_mcp_tokens
        (token_hash,connection_id,kind,scopes,resource,expires_at) VALUES
        ($1,$3,'access',$4,$5,least(now()+interval '15 minutes',$6::timestamptz)),
        ($2,$3,'refresh',$4,$5,least(now()+interval '30 days',$6::timestamptz))
        RETURNING kind, floor(extract(epoch FROM expires_at-issued_at))::integer AS seconds`,
        [digest(access), digest(refresh), g.id, granted, resource, g.expires_at],
      );
      if (isCode) await this.audit(tx, staff.id, "oauth_code_exchanged", null);
      return {
        access_token: access,
        refresh_token: refresh,
        token_type: "Bearer",
        expires_in: issued.find((row) => row.kind === "access")!.seconds,
        scope: granted.join(" "),
      };
    });
    if (result === "invalid_scope") throw new OAuthError(400, "invalid_scope");
    if (result === "limited") throw new OAuthError(429, "rate_limit_exceeded");
    if (!result) throw new OAuthError(400, "invalid_grant");
    return result;
  }

  async authenticate(token: string): Promise<Authority | undefined> {
    const { rows: [row] } = await this.pool.query(
      `SELECT s.id AS "staffId",s.role,g.id AS "connectionId",
      g.client_id AS "clientId",g.scopes AS consent,t.scopes,floor(extract(epoch FROM t.expires_at))::bigint AS expiry
      FROM erp_mcp_tokens t JOIN erp_mcp_connections g ON g.id=t.connection_id JOIN erp_staff s ON s.id=g.staff_id
      WHERE t.token_hash=$1 AND t.kind='access' AND t.resource=$2 AND g.resource=$2
        AND t.expires_at>now() AND g.expires_at>now() AND g.revoked_at IS NULL AND s.active`,
      [digest(token), resource],
    );
    if (!row) return;
    const allowed = grantScopes(row.role, row.consent, row.scopes);
    if (allowed.includes(readScope)) {
      return {
        staffId: row.staffId,
        role: row.role,
        connectionId: row.connectionId,
        clientId: row.clientId,
        scopes: allowed,
        expiresAt: Number(row.expiry),
      };
    }
  }

  async limit(kind: "survey_open" | "survey_submit" | "sign_view" | "sign_submit" | "intake" | "staff" | "ip" | "protocol" | "refresh" | "preview", subject: string, db: Pool | PoolClient = this.pool) {
    const hash = createHmac("sha256", this.secret).update(kind + "/" + subject).digest();
    // 공개 폼만 쓰는 기간에도 만료된 IP 카운터를 회수한다.
    const expire = ["intake","sign_view","sign_submit","survey_open","survey_submit"].includes(kind) ? "WITH expired AS (DELETE FROM erp_mcp_rate_buckets WHERE starts_at<now()-interval '2 days') " : "";
    const { rows } = await db.query(
      expire + `INSERT INTO erp_mcp_rate_buckets(bucket_hash,window_kind,starts_at,hits)
      SELECT $1::bytea,$3::text,date_trunc('minute',now()),1
      UNION ALL SELECT $1::bytea,'day_kst', date_trunc('day',now(),'Asia/Seoul'),1 WHERE $2::boolean
      ON CONFLICT (bucket_hash,window_kind,starts_at) DO UPDATE SET hits=erp_mcp_rate_buckets.hits+1
      RETURNING window_kind,hits`,
      [hash, kind === "staff", kind.startsWith("survey_")?kind:"minute"],
    );
    const perMinute = ["sign_submit","survey_submit"].includes(kind) ? 3 : kind === "protocol" ? 60 : kind === "preview" ? 2 : 10;
    return rows.every((r) => r.hits <= (r.window_kind === "day_kst" ? 100 : perMinute));
  }

  private async audit(tx: PoolClient, staffId: string, name: string, count: number | null) {
    await tx.query(
      `INSERT INTO erp_activity(entity,action,staff_id,via,mcp_tool_name,mcp_result_count)
      VALUES ('auth','read',$1,'mcp',$2,$3)`,
      [staffId, name, count],
    );
  }

  async record(auth: Authority, tool: string, count: number | null) {
    await this.transaction(async (tx) => {
      await this.audit(tx, auth.staffId, tool, count);
      await tx.query("UPDATE erp_mcp_connections SET last_used_at=now() WHERE id=$1", [auth.connectionId]);
    });
  }

  async list(staffId: string) {
    const { rows } = await this.pool.query(
      `SELECT g.id,g.client_id AS "clientId",s.name AS "staffName",
      g.scopes,g.granted_at AS "grantedAt",g.expires_at AS "expiresAt",g.last_used_at AS "lastUsedAt"
      FROM erp_mcp_connections g JOIN erp_staff s ON s.id=g.staff_id
      JOIN erp_staff actor ON actor.id=$1 AND actor.active
      WHERE (g.staff_id=actor.id OR actor.role='owner') AND g.revoked_at IS NULL AND g.expires_at>now()
        AND EXISTS(SELECT FROM erp_mcp_tokens t WHERE t.connection_id=g.id AND t.kind='refresh' AND t.consumed_at IS NULL AND t.expires_at>now())
      ORDER BY g.granted_at DESC,g.id`,
      [staffId],
    );
    return rows;
  }

  async revoke(staffId: string, id: string) {
    await this.transaction(async (tx) => {
      const { rows: [grant] } = await tx.query(
        `UPDATE erp_mcp_connections g SET revoked_at=now()
        FROM erp_staff actor WHERE g.id=$2 AND actor.id=$1 AND actor.active
          AND (actor.role='owner' OR g.staff_id=actor.id) AND g.revoked_at IS NULL
        RETURNING g.staff_id`,
        [staffId, id],
      );
      if (!grant) throw new OAuthError(404, "not_found");
      if (grant.staff_id !== staffId) await this.audit(tx, staffId, "oauth_staff_connection_revoked", null);
    });
  }
}
