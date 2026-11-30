import { ErpStoreError } from "./error";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, asc, desc, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import { erpBankOperations as operations, erpStaff as staff } from "../../shared/erp-schema";
import {
  paypleAlerts as alerts,
  paypleChecks as checks,
  paypleSettings as settings,
} from "../../shared/erp-payple-schema";
import { type HubEnvironment, type HubResult, merchant, type Upload } from "../../shared/erp-payple";
import { actor, type BillingDb, type BillingTx } from "./billing-records";
import { conflict, missing } from "./billing-domain";

const scope = (env: HubEnvironment) => and(eq(checks.environment, env), eq(checks.merchant, merchant));
const serial = (tx: BillingTx, env: HubEnvironment) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"payple/" + env},0))`);
async function openCheck(
  tx: BillingTx,
  environment: HubEnvironment,
  dailyOn?: string,
  dailyAttempt?: number,
) {
  const [pending] = await tx.select().from(checks).where(and(scope(environment), isNull(checks.result)));
  if (pending) {
    if (dailyOn && pending.dailyOn !== dailyOn) {
      await tx.update(checks).set({ dailyOn, dailyAttempt }).where(eq(checks.id, pending.id));
    }
    return pending;
  }
  const [created] = await tx.insert(checks).values({ environment, merchant, dailyOn, dailyAttempt })
    .returning();
  return created;
}
export function scheduleDay(now: number) {
  const kst = new Date(now + 9 * 3600000);
  return kst.getUTCHours() >= 9 ? kst.toISOString().slice(0, 10) : null;
}
type Band = "normal" | "warning" | "negative";
export const bandOf = (balance: number, threshold: number | null): Band =>
  balance < 0 ? "negative" : threshold !== null && balance < threshold ? "warning" : "normal";
export function transition(previous: Band | null, current: Band) {
  if ((previous ?? "normal") === current) return null;
  return current === "normal" ? "recovered" : current;
}
export function balanceView(last: HubResult | null, good: HubResult | null, now: number) {
  const success = good?.ok ? good : null;
  return {
    last,
    success,
    stale: !!success && now - Date.parse(success.asOf) > 86400000,
    status: last && !last.ok
      ? (last.code === "NOT_CONNECTED" ? "미연결" : "조회 실패")
      : success
      ? "연결됨"
      : "미연결",
  };
}
export function newerObservation(result: Extract<HubResult, { ok: true }>, previous: HubResult | null) {
  return !previous?.ok || Date.parse(result.asOf) > Date.parse(previous.asOf) ||
    (result.asOf === previous.asOf && Date.parse(result.startedAt) > Date.parse(previous.startedAt));
}
function latestSuccess(tx: BillingTx, environment: HubEnvironment, acceptedOnly = false) {
  return tx.select().from(checks).where(
    and(
      scope(environment),
      sql`${checks.result}->>'ok'='true'`,
      acceptedOnly
        ? eq(checks.assessment, "accepted")
        : or(eq(checks.assessment, "accepted"), eq(checks.assessment, "review")),
    ),
  ).orderBy(desc(checks.observedAt), desc(checks.startedAt), desc(checks.id)).limit(1);
}
export function abnormalDrop(before: number, after: number, limitWon: number, limitPercent: number) {
  const difference = BigInt(before) - BigInt(after);
  return difference > BigInt(limitWon) &&
    difference * BigInt(100) > BigInt(Math.abs(before)) * BigInt(limitPercent);
}
async function enqueueAlert(
  tx: BillingTx,
  id: string,
  kind: "review" | "negative" | "warning" | "recovered",
) {
  const owners = await tx.select({ id: staff.id }).from(staff).where(
    and(eq(staff.active, true), isNull(staff.archivedAt), eq(staff.role, "owner")),
  );
  for (const owner of owners) await tx.insert(alerts).values({ snapshotId: id, staffId: owner.id, kind });
}
async function acceptBalance(tx: BillingTx, id: string, balance: number, cfg: typeof settings.$inferSelect) {
  const band = bandOf(balance, cfg.threshold), kind = transition(cfg.band, band);
  await tx.update(settings).set({ band }).where(eq(settings.id, 1));
  await tx.update(alerts).set({ cancelledAt: sql`now()` }).where(
    and(eq(alerts.kind, "review"), isNull(alerts.sentAt), isNull(alerts.cancelledAt)),
  );
  if (kind) await enqueueAlert(tx, id, kind);
}
export class PaypleBalance {
  constructor(private db: BillingDb, private now = Date.now) {}
  async refresh(staffId: string, environment: HubEnvironment, requestKey: string) {
    const digest = createHash("sha256").update(environment + "/" + merchant).digest("hex");
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId, true);
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${"bank-request/" + requestKey},0))`,
      );
      await serial(tx, environment);
      const [receipt] = await tx.select().from(operations).where(eq(operations.requestKey, requestKey));
      if (receipt) {
        if (
          receipt.action !== "payple_refresh" || receipt.staffId !== staffId || receipt.inputDigest !== digest
        ) throw conflict();
        return { id: receipt.resultIds[0] };
      }
      const day = scheduleDay(this.now());
      const [daily] = day
        ? await tx.select().from(checks).where(and(scope(environment), eq(checks.dailyOn, day))).orderBy(
          desc(checks.dailyAttempt),
        ).limit(1)
        : [];
      const simultaneous = daily?.result?.ok && this.now() - Date.parse(daily.result.startedAt) < 60000;
      const row = simultaneous ? daily : await openCheck(tx, environment);
      await tx.insert(operations).values({
        staffId,
        action: "payple_refresh",
        requestKey,
        inputDigest: digest,
        resultIds: [row.id],
      });
      return { id: row.id };
    });
  }
  claim(environment: HubEnvironment) {
    return this.db.transaction(async (tx) => {
      await serial(tx, environment);
      const day = scheduleDay(this.now());
      if (day) {
        const [daily] = await tx.select().from(checks).where(and(scope(environment), eq(checks.dailyOn, day)))
          .orderBy(desc(checks.dailyAttempt)).limit(1);
        const retryDelayMs = [5 * 60000, 15 * 60000];
        const attempt = daily?.dailyAttempt ?? 0;
        if (
          !daily || (daily.result?.ok === false && attempt >= 1 && attempt <= retryDelayMs.length &&
            this.now() >= Date.parse(daily.result.checkedAt) + retryDelayMs[attempt - 1])
        ) {
          await openCheck(tx, environment, day, attempt + 1);
        }
      }
      const [row] = await tx.select().from(checks).where(and(scope(environment), isNull(checks.result)));
      if (!row || (row.leaseUntil && Date.parse(row.leaseUntil) > this.now())) return { id: null };
      await tx.update(checks).set({ leaseUntil: new Date(this.now() + 90000).toISOString() }).where(
        eq(checks.id, row.id),
      );
      return { id: row.id };
    });
  }
  async save({ environment, id, result }: Upload) {
    return this.db.transaction(async (tx) => {
      await serial(tx, environment);
      const [row] = await tx.select().from(checks).where(and(scope(environment), eq(checks.id, id))).for(
        "update",
      );
      if (!row) throw missing();
      if (row.result) {
        if (!isDeepStrictEqual(row.result, result)) throw conflict("같은 조회에 다른 결과가 있습니다.");
        return { id };
      }
      const started = Date.parse(result.startedAt), checked = Date.parse(result.checkedAt);
      if (
        started < Date.parse(row.requestedAt) - 60000 || checked < started || checked > this.now() + 60000 ||
        (result.ok && Date.parse(result.asOf) > checked + 60000)
      ) throw new ErpStoreError(422, "조회 시각을 확인해 주세요.");
      let assessment: typeof checks.$inferSelect["assessment"] = null;
      if (result.ok) {
        const [latest] = await latestSuccess(tx, environment);
        assessment = newerObservation(result, latest?.result ?? null) ? "accepted" : "stale";
        if (environment === "live" && assessment === "accepted") {
          const [cfg] = await tx.select().from(settings).where(eq(settings.id, 1)).for("update");
          const [trusted] = latest?.assessment === "review"
            ? await latestSuccess(tx, environment, true)
            : [latest];
          if (
            trusted?.result?.ok &&
            abnormalDrop(trusted.result.balance, result.balance, cfg.dropWon, cfg.dropPercent)
          ) {
            assessment = "review";
            if (latest?.assessment !== "review") await enqueueAlert(tx, id, "review");
          } else await acceptBalance(tx, id, result.balance, cfg);
        }
      }
      await tx.update(checks).set({
        result,
        assessment,
        startedAt: result.startedAt,
        observedAt: result.ok ? result.asOf : result.checkedAt,
        leaseUntil: null,
      }).where(eq(checks.id, id));
      return { id };
    });
  }
  confirmReview(staffId: string, id: string) {
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId, true);
      await serial(tx, "live");
      const [latest] = await latestSuccess(tx, "live");
      if (latest?.id !== id || !latest.result?.ok) throw conflict("최신 운영 조회를 다시 확인해 주세요.");
      if (latest.reviewedAt) return { id };
      if (latest.assessment !== "review") throw conflict("대표 확인 대상이 아닙니다.");
      const [cfg] = await tx.select().from(settings).where(eq(settings.id, 1)).for("update");
      await tx.update(checks).set({ assessment: "accepted", reviewedBy: staffId, reviewedAt: sql`now()` })
        .where(eq(checks.id, id));
      await acceptBalance(tx, id, latest.result.balance, cfg);
      return { id };
    });
  }
  summary(environment: HubEnvironment) {
    return this.db.transaction(async (tx) => {
      const [last] = await tx.select().from(checks).where(and(scope(environment), isNotNull(checks.result)))
        .orderBy(desc(checks.startedAt), desc(checks.observedAt)).limit(1);
      const [latest] = await latestSuccess(tx, environment);
      const review = latest?.assessment === "review" && latest.result?.ok
        ? { id: latest.id, result: latest.result }
        : null;
      const [good] = review ? await latestSuccess(tx, environment, true) : [latest];
      const [pending] = await tx.select({ id: checks.id }).from(checks).where(
        and(scope(environment), isNull(checks.result)),
      );
      const [cfg] = await tx.select().from(settings).where(eq(settings.id, 1));
      return {
        ...balanceView(last?.result ?? null, good?.result ?? null, this.now()),
        review,
        ...(review && { status: "확인 필요" }),
        dropWon: cfg.dropWon,
        dropPercent: cfg.dropPercent,
        pending: !!pending,
        threshold: cfg.threshold,
        bankField: cfg.bankField,
      };
    }, { isolationLevel: "repeatable read" });
  }
  async alertQueue() {
    return this.db.select({
      id: alerts.id,
      user: staff.slackUserId,
      kind: alerts.kind,
      balance: sql<number>`(${checks.result}->>'balance')::float8`,
    })
      .from(alerts).innerJoin(staff, eq(staff.id, alerts.staffId)).innerJoin(
        checks,
        eq(checks.id, alerts.snapshotId),
      )
      .where(
        and(
          isNull(alerts.sentAt),
          isNull(alerts.cancelledAt),
          eq(checks.environment, "live"),
          eq(staff.role, "owner"),
          eq(staff.active, true),
          isNull(staff.archivedAt),
          isNotNull(staff.slackUserId),
          or(isNull(staff.lockedUntil), sql`${staff.lockedUntil}<=now()`),
        ),
      )
      .orderBy(asc(checks.observedAt), asc(alerts.id)).limit(30);
  }
  async sent(id: string) {
    await this.db.update(alerts).set({ sentAt: sql`now()` }).where(
      and(eq(alerts.id, id), isNull(alerts.sentAt)),
    );
    return { id };
  }
}
