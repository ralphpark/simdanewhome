import { requestScope } from "./service-requests";
import { randomUUID } from "node:crypto";
import { and, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { del, get, put } from "@vercel/blob";
import {
  erpSiteAssets as assets,
  erpStaff,
  erpVisits as visits,
  fieldPhotos as photos,
  signContracts,
  visitChecks,
} from "../../shared/erp-schema";
import { type PhotoMeta, photoMeta } from "../../shared/erp-visit-report";
import { actor, type BillingDb, type BillingTx as Tx } from "./billing-records";
import { conflict, denied, missing } from "./billing-domain";
import { auditVisit, lockAssetScope, lockEmployees } from "./visits";
import { cleanFieldJpeg, photoLimit } from "./field-jpeg";
import { sha256 } from "./quote-pdf";
import { ErpStoreError } from "./error";
export async function visitScope(tx: Tx, id: string, staffId: string, mode: "share" | "update" = "update") {
  const [staff] = await tx.select({ id: erpStaff.id, role: erpStaff.role }).from(erpStaff).where(
    eq(erpStaff.id, staffId),
  );
  if (!staff) throw denied();
  const [hint] = await tx.select({ assigned: visits.assignedTo, contract: visits.contractId }).from(visits)
    .where(eq(visits.id, id));
  if (!hint || staff.role !== "owner" && hint.assigned !== staffId) throw missing();
  if (hint.contract) {
    await tx.select({ id: signContracts.id }).from(signContracts).where(eq(signContracts.id, hint.contract))
      .for("share");
  }
  await lockEmployees(tx, [staffId, hint.assigned], mode === "share" ? "share" : "no key update");
  const me = await actor(tx, staffId);
  const [v] = await tx.select().from(visits).where(and(eq(visits.id, id), isNull(visits.archivedAt))).for(
    mode,
  );
  if (!v || me.role !== "owner" && v.assignedTo !== me.id) throw missing();
  if (v.assignedTo !== hint.assigned) throw conflict();
  return { v, me };
}
export const photoCaps = { visit: 8, asset: 1, request: 3 } as const;
export type Parent = { kind: "visit" | "asset" | "request"; id: string };
async function photoScope(tx: Tx, parent: Parent, staffId: string, write: boolean) {
  if(parent.kind==="request"){
    const {r}=await requestScope(tx,parent.id,staffId,write);
    if(write && r.state==="closed")throw conflict("종결한 요청입니다.");
    return {site:r.siteId,items:[],excluded:[]};
  }
  if (parent.kind === "visit") {
    const { v, me } = await visitScope(tx, parent.id, staffId, write ? "update" : "share");
    const [draft] = await tx.select().from(visitChecks).where(eq(visitChecks.visitId, v.id));
    if (
      write &&
      (!draft || draft.frozen || draft.purgedAt || !["scheduled", "postponed", "done"].includes(v.state) ||
        v.state === "done" && me.role !== "owner")
    ) throw conflict("편집 가능한 점검을 먼저 열어 주세요.");
    return { site: v.siteId, items: draft?.items ?? [], excluded: draft?.excluded ?? [] };
  }
  const [a] = await tx.select().from(assets).where(eq(assets.id, parent.id));
  if (!a) throw missing();
  const [viewer] = await tx.select({ id: erpStaff.id, role: erpStaff.role }).from(erpStaff).where(
    eq(erpStaff.id, staffId),
  );
  if (!viewer) throw denied();
  await lockAssetScope(tx, viewer, a.siteId, !write);
  const [live] = await tx.select().from(assets).where(eq(assets.id, a.id)).for(write ? "update" : "share");
  if (!live || live.archivedAt || live.state === "retired") throw missing();
  return { site: a.siteId, items: [], excluded: [] };
}
export const activePhoto = () =>
  or(
    eq(photos.state, "ready"),
    and(eq(photos.state, "reserved"), gt(photos.createdAt, new Date(Date.now() - 86400000).toISOString())),
  );
const onParent = (p: Parent) => p.kind === "visit" ? eq(photos.visitId, p.id) : p.kind==="request"?eq(photos.requestId,p.id):eq(photos.assetId, p.id);
const occupiedPhotos = (tx: Tx, p: Parent) => tx.select({ id: photos.id }).from(photos).where(
  and(onParent(p), isNull(photos.archivedAt), isNull(photos.releasedAt), activePhoto()),
);
const fields = {
  id: photos.id,
  key: photos.key,
  itemId: photos.itemId,
  stage: photos.stage,
  caption: photos.caption,
  include: photos.include,
  state: photos.state,
  releasedAt: photos.releasedAt,
};
const provider = {
  put: async (key: string, b: Buffer, token: string) => {
    await put(key, b, {
      access: "private",
      token,
      addRandomSuffix: false,
      allowOverwrite: false,
      contentType: "image/jpeg",
    });
  },
  get: async (key: string, token: string) => {
    const r = await get(key, { access: "private", token, useCache: false });
    return r?.stream ?? null;
  },
  del: (keys: string[], token: string) => del(keys, { token }),
};
async function checkedBytes(stream: ReadableStream<Uint8Array>, bytes: number, hash: string) {
  const reader = stream.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > bytes || size > photoLimit) {
        await reader.cancel();
        throw conflict("저장된 사진 크기가 다릅니다.");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const data = Buffer.concat(chunks);
  if (size !== bytes || sha256(data) !== hash) throw conflict("저장된 사진 내용이 다릅니다.");
  return data;
}
export class FieldPhotos {
  constructor(
    private db: BillingDb,
    private storage = provider,
    private credential = () => process.env.ERP_PHOTO_BLOB_READ_WRITE_TOKEN,
  ) {}
  enabled() {
    return !!this.credential();
  }
  private token() {
    const t = this.credential();
    if (!t) throw new ErpStoreError(503, "사진 저장 기능이 꺼져 있습니다.");
    return t;
  }
  async list(tx: Tx, p: Parent) {
    return tx.select(fields).from(photos).where(
      and(onParent(p), isNull(photos.archivedAt), activePhoto()),
    );
  }
  async inspect(p: Parent, staff: string) {
    return this.db.transaction(async (tx) => {
      await photoScope(tx, p, staff, false);
      return { enabled: this.enabled(), photos: await this.list(tx, p) };
    });
  }
  async upload(p: Parent, staff: string, meta: PhotoMeta, original: Buffer, small: Buffer) {
    const token = this.token();
    meta = photoMeta.parse(meta);
    if(p.kind==="request" && (meta.include||meta.itemId))throw conflict("요청 사진은 요청에만 연결할 수 있습니다.");
    const archive = cleanFieldJpeg(original, 1600), report = cleanFieldJpeg(small, 1024);
    const hash = sha256(archive),
      reportHash = sha256(report),
      inputHash = sha256(JSON.stringify([p, staff, meta, hash, reportHash]));
    const { row, retry } = await this.db.transaction(async (tx) => {
      const scope = await photoScope(tx, p, staff, true);
      if (meta.itemId && !scope.items.some((i) => i.id === meta.itemId)) {
        throw conflict("이 방문의 점검 대상을 선택해 주세요.");
      }
      if (scope.excluded.some((e) => e.key === meta.key)) throw conflict("제외한 사진입니다.");
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"field-photo/" + meta.key}))`);
      const prior = await tx.select().from(photos).where(eq(photos.key, meta.key)).for("update");
      if (prior.some(r => r.inputHash !== inputHash)) throw conflict("사진 등록 내용이 변경되었습니다.");
      const old = prior.find(r => r.state === "reserved" || r.state === "ready");
      if (old?.archivedAt) throw conflict("보관 종료한 사진입니다.");
      if (old?.state === "ready") return { row: old, retry: true };
      const expired = old && Date.now() - Date.parse(old.createdAt) >= 86400000;
      if (old && !expired && !old.releasedAt) return { row: old, retry: true };
      const slots = await occupiedPhotos(tx, p);
      if (slots.length >= photoCaps[p.kind]) throw conflict("사진 등록 한도에 도달했습니다.");
      if (old && !expired) {
        await tx.update(photos).set({ releasedAt: null }).where(eq(photos.id, old.id));
        return { row: old, retry: true };
      }
      if (old) await tx.update(photos).set({ state: "purging" }).where(eq(photos.id, old.id));
      const id = randomUUID(), prefix = "erp-field/" + id;
      const [r] = await tx.insert(photos).values({
        id,
        siteId: scope.site,
        visitId: p.kind === "visit" ? p.id : null,
        requestId:p.kind==="request"?p.id:null,
        assetId: p.kind === "asset" ? p.id : null,
        itemId: meta.itemId,
        objectKey: prefix + "/archive.jpg",
        reportKey: prefix + "/report.jpg",
        state: "reserved",
        hash,
        reportHash,
        bytes: archive.length,
        reportBytes: report.length,
        ...{ stage: meta.stage, caption: meta.caption, include: meta.include },
        key: meta.key,
        inputHash,
        createdBy: staff,
        createdAt: new Date().toISOString(),
      }).returning();
      return { row: r, retry: false };
    });
    if (row.state !== "ready") {
      try {
        for (const [key, data, digest] of [[row.objectKey, archive, hash], [row.reportKey, report, reportHash]] as const) {
          const existing = retry && await this.storage.get(key, token);
          if (existing) await checkedBytes(existing, data.length, digest);
          else {
            try {
              await this.storage.put(key, data, token);
            } catch (err) {
              // 동시에 같은 키가 생성됐거나 응답만 유실된 경우에만 성공으로 복구한다.
              const stored = await this.storage.get(key, token);
              if (!stored) throw err;
              await checkedBytes(stored, data.length, digest);
            }
          }
        }
      } catch (err) {
        await this.db.update(photos).set({ releasedAt: new Date().toISOString() })
          .where(and(eq(photos.id, row.id), eq(photos.state, "reserved")));
        throw err;
      }
      try {
        await this.db.transaction(async (tx) => {
          await photoScope(tx, p, staff, true);
          const [current] = await tx.select().from(photos).where(eq(photos.id, row.id)).for("update");
          if (current?.state === "reserved" && current.releasedAt) {
            const slots = await occupiedPhotos(tx, p);
            if (slots.length >= photoCaps[p.kind]) throw conflict("사진 등록 한도에 도달했습니다.");
          }
          const [ready] = await tx.update(photos).set({ state: "ready", releasedAt: null }).where(
            and(
              eq(photos.id, row.id),
              isNull(photos.archivedAt),
              or(
                eq(photos.state, "ready"),
                and(
                  eq(photos.state, "reserved"),
                  gt(photos.createdAt, new Date(Date.now() - 86400000).toISOString()),
                ),
              ),
            ),
          ).returning({ id: photos.id });
          if (!ready) throw conflict("사진 예약이 만료되었습니다.");
        });
      } catch (error) {
        // 같은 키의 다른 전송이 먼저 확정했으면 그 바이트를 보존한다.
        const discard = await this.db.transaction(async (tx) => {
          const [r] = await tx.select({ state: photos.state }).from(photos).where(eq(photos.id, row.id)).for(
            "update",
          );
          if (r?.state === "ready") return false;
          if (r?.state === "reserved") {
            await tx.update(photos).set({ state: "purging" }).where(eq(photos.id, row.id));
          }
          return true;
        });
        if (discard) await this.storage.del([row.objectKey, row.reportKey], token);
        throw error;
      }
    }
    return { id: row.id };
  }
  async stream(p: Parent, staff: string, id: string, small: boolean, read = false) {
    const authorize = (log = false) =>
      this.db.transaction(async (tx) => {
        const { site } = await photoScope(tx, p, staff, false);
        const [r] = await tx.select().from(photos).where(
          and(
            onParent(p),
            eq(photos.id, id),
            eq(photos.siteId, site),
            eq(photos.state, "ready"),
            isNull(photos.archivedAt),
          ),
        );
        if (!r) throw missing();
        if (log) {
          await auditVisit(
            tx,
            p.kind === "visit" ? "visit" : p.kind==="request"?"service_request":"site_asset",
            p.id,
            staff,
            "read",
            "현장 사진 열람 · " + id,
          );
        }
        return r;
      });
    const r = await authorize(),
      stream = await this.storage.get(small ? r.reportKey : r.objectKey, this.token());
    if (!stream) throw missing();
    const bytes = await checkedBytes(stream, small ? r.reportBytes : r.bytes, small ? r.reportHash : r.hash);
    await authorize(read);
    return new Response(new Uint8Array(bytes)).body!;
  }
  async reportBytes(visitId: string, staff: string, id: string, hash: string) {
    const stream = await this.stream({ kind: "visit", id: visitId }, staff, id, true);
    const bytes = Buffer.from(await new Response(stream).arrayBuffer());
    if (bytes.length > photoLimit || sha256(bytes) !== hash) {
      throw conflict("보고서 사진을 다시 확인해 주세요.");
    }
    return bytes;
  }
  async purge(row: typeof photos.$inferSelect) {
    const token = this.token();
    const [stored] = await this.db.select().from(photos).where(
      and(eq(photos.id, row.id), eq(photos.state, "purging")),
    );
    if (!stored) return;
    await this.storage.del([stored.objectKey, stored.reportKey], token);
    await this.db.execute(sql`SELECT public.erp_finish_field_photo_purge(${row.id}::uuid)`);
  }
  async retireAsset(id: string, staff: string, photoId: string) {
    return this.db.transaction(async (tx) => {
      await photoScope(tx, { kind: "asset", id }, staff, true);
      const now = new Date();
      const [r] = await tx.update(photos).set({
        archivedAt: now.toISOString(),
        retainUntil: new Date(Date.UTC(now.getUTCFullYear() + 1, now.getUTCMonth(), now.getUTCDate()))
          .toISOString().slice(0, 10),
      })
        .where(
          and(
            eq(photos.assetId, id),
            eq(photos.id, photoId),
            isNull(photos.archivedAt),
            ne(photos.state, "purged"),
          ),
        ).returning({ id: photos.id });
      if (!r) throw missing();
      return r;
    });
  }
}
