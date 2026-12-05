import { randomBytes, randomUUID } from "node:crypto";
import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import {
  driveConnections as c,
  driveCopies as copies,
  visitDriveCopies,visitReports,erpVisits,
  driveDestinations as dest,
  driveLinks as links,
  driveStates as states,
  erpClients,
  erpOpportunities as ops,
  erpQuoteFiles as files,
  erpQuoteRevisions as revisions,
  erpQuotes as quotes,
  erpSites,
  type ErpStaff,
  erpStaff,
  signContracts,
} from "../../shared/erp-schema";
import { type JobDb, withErpJobLock } from "./job-lock";
import { canMoveOpportunity } from "../../shared/erp-crm";
import { publicLabel } from "../../shared/erp-validation";
import { actor, type BillingDb, type BillingTx as Tx } from "./billing-records";
import { conflict, denied, missing } from "./billing-domain";
import { ErpStoreError } from "./error";
import {
  allowPickedFolder,
  authorization,
  decryptRefresh,
  digest,
  type DriveConfig,
  driveConfig,
  DriveFault,
  DriveGoogle,
  encryptRefresh,
  fileLink,
  oauthVerifier,
} from "./drive-google";
import { z } from "zod";

export const targetType = z.enum(["client", "site", "opportunity", "quote", "contract"]);
type Target = z.infer<typeof targetType>;
type Staff = Pick<ErpStaff, "id" | "role">;
type Connection = typeof c.$inferSelect;
type Copy = typeof copies.$inferSelect;
const noSecrets = { cipher: null, iv: null, tag: null, keyVersion: null };
function isMissingTable(e: unknown) {
  const err = e as { code?: string; cause?: { code?: string } } | undefined;
  return err?.code === "42P01" || err?.cause?.code === "42P01";
}
function sameGrant(a: Connection, b: Connection) {
  return a.id === b.id && a.disconnectedAt === b.disconnectedAt &&
    Buffer.from(a.iv ?? []).equals(Buffer.from(b.iv ?? []));
}
function checkGrant(live: Connection, snapshot: Connection) {
  if (live.state === "disconnected" || live.state === "reconnect") throw new DriveFault("credential");
  if (!sameGrant(live, snapshot)) throw new DriveFault("transient");
}
const off = () => new ErpStoreError(503, "드라이브 연결 꺼짐");
async function resume(tx: Tx, id: string, folder: string, now: string) {
  await tx.update(copies).set({ state: "pending", due: now, attempts: 0, errorClass: null }).where(and(
    eq(copies.connectionId, id),
    eq(copies.folder, folder),
    eq(copies.state, "paused"),
    inArray(copies.errorClass, ["credential", "folder"]),
  ));
}
const canUse = (row: Connection, staff: Staff) => row.staffId === staff.id || row.audience === "team";
const fields = {
  id: c.id,
  staffId: c.staffId,
  label: c.label,
  email: c.email,
  audience: c.audience,
  state: c.state,
  folder: c.folder,
  folderName: c.folderName,
  revokeResult: c.revokeResult,
};
async function connection(tx: Tx, id: string) {
  const [row] = await tx.select().from(c).where(eq(c.id, id)).for("update");
  if (!row) throw missing();
  return row;
}
async function target(tx: Tx, type: Target, id: string, staff: Staff, write: boolean | "attach") {
  const table =
    { client: erpClients, site: erpSites, opportunity: ops, quote: quotes, contract: signContracts }[type];
  const [row] = await tx.select({ archived: table.archivedAt }).from(table).where(eq(table.id, id)).for(
    "share",
  );
  if (!row) throw missing();
  if (type === "contract" && !write && row.archived) throw missing();
  if (write && row.archived) throw conflict("보관한 대상입니다.");
  if (write === "attach" && staff.role !== "owner") {
    if (type === "opportunity") {
      const [op] = await tx.select({ assigned: ops.assignedTo }).from(ops).where(eq(ops.id, id));
      if (!op || !canMoveOpportunity(op.assigned, staff)) throw denied();
    } else if (type === "quote") {
      const [head] = await tx.select({
        assigned: ops.assignedTo,
        terms: revisions.terms,
        frozen: revisions.frozenAt,
      }).from(quotes)
        .innerJoin(ops, eq(quotes.opportunityId, ops.id)).innerJoin(
          revisions,
          and(eq(revisions.quoteId, quotes.id), eq(revisions.revision, quotes.latest)),
        ).where(eq(quotes.id, id)).for("share");
      if (!head || !canMoveOpportunity(head.assigned, staff) || head.terms.useSeal || head.frozen) {
        throw denied();
      }
    }
  }
  if (type === "contract" && staff.role !== "owner") {
    const [own] = await tx.select({ id: signContracts.id }).from(signContracts).where(
      and(eq(signContracts.id, id), eq(signContracts.assignedTo, staff.id)),
    );
    if (!own) throw denied();
  }
}
async function assignment(tx: Tx, revisionId: string) {
  const [r] = await tx.select({
    quoteId: quotes.id,
    assignedTo: ops.assignedTo,
    archived: quotes.archivedAt,
    revision: revisions.revision,
    latest: quotes.latest,
    frozen: revisions.frozenAt,
    terms: revisions.terms,
  }).from(revisions)
    .innerJoin(quotes, eq(quotes.id, revisions.quoteId)).innerJoin(ops, eq(ops.id, quotes.opportunityId)).where(
      eq(revisions.id, revisionId),
    );
  if (!r) throw missing();
  return r;
}
export class DriveService {
  constructor(
    private db: BillingDb,
    private config = driveConfig,
    private google = new DriveGoogle(),
    private clock = () => new Date(),
    private runLocked = (db: BillingDb, work: (db: JobDb) => Promise<void>, key="erp-drive-copies") =>
      withErpJobLock(db, key, undefined, work),
  ) {}
  private cfg() {
    const cfg = this.config();
    if (!cfg) throw off();
    return cfg;
  }
  private now() {
    return this.clock().toISOString();
  }
  async settings(staff: Staff) {
    if (!this.config()) return { enabled: false, accounts: [], allowPickedFolder: false };
    try {
      const rows = await this.db.select({
        ...fields,
        ownerRole: erpStaff.role,
        ownerActive: erpStaff.active,
        archived: erpStaff.archivedAt,
      }).from(c)
        .innerJoin(erpStaff, eq(erpStaff.id, c.staffId)).where(
          or(eq(c.staffId, staff.id), eq(c.audience, "team")),
        ).orderBy(asc(c.createdAt));
      return {
        enabled: true,
        allowPickedFolder,
        accounts: rows.filter((r) =>
          r.staffId === staff.id ||
          (r.ownerRole === "owner" && r.ownerActive && !r.archived && r.state === "active")
        ).map((r) => ({
          id: r.id,
          mine: r.staffId === staff.id,
          label: publicLabel(r.label),
          email: r.staffId === staff.id ? publicLabel(r.email) : null,
          folderName: publicLabel(r.folderName ?? ""),
          audience: r.audience,
          state: r.state,
          revokeResult: r.staffId === staff.id ? r.revokeResult : null,
        })),
      };
    } catch (e) {
      if (isMissingTable(e)) return { enabled: false, accounts: [], allowPickedFolder: false };
      throw e;
    }
  }
  async begin(staff: Staff, session: string, connectionId?: string) {
    const cfg = this.cfg(), state = randomBytes(32).toString("base64url");
    await this.db.transaction(async (tx) => {
      await actor(tx, staff.id);
      if (connectionId && (await connection(tx, connectionId)).staffId !== staff.id) throw denied();
      await tx.insert(states).values({
        hash: digest(state),
        staffId: staff.id,
        sessionHash: digest(session),
        connectionId,
        expires: new Date(+this.clock() + 600000).toISOString(),
      });
    });
    return { url: authorization(cfg, state, oauthVerifier(cfg, state, session)) };
  }
  async callback(staff: Staff, session: string, state: string, code?: string) {
    const cfg = this.cfg();
    const [nonce] = await this.db.update(states).set({ used: this.now() }).where(
      and(
        eq(states.hash, digest(state)),
        eq(states.staffId, staff.id),
        eq(states.sessionHash, digest(session)),
        isNull(states.used),
        gt(states.expires, this.now()),
      ),
    ).returning({ connectionId: states.connectionId });
    if (!nonce || !code) throw denied();
    const tokens = await this.google.exchange(cfg, code, oauthVerifier(cfg, state, session));
    const [prior] = await this.db.select().from(c).where(
      and(eq(c.staffId, staff.id), eq(c.account, tokens.account)),
    );
    if (nonce.connectionId && nonce.connectionId !== prior?.id) throw denied();
    let refresh = tokens.refresh_token;
    if (!refresh) {
      if (!prior || prior.state === "disconnected") throw new DriveFault("credential");
      try {
        const old = decryptRefresh(cfg, prior);
        const checked = await this.google.tokens(cfg, { grant_type: "refresh_token", refresh_token: old });
        refresh = checked.refresh_token ?? old;
      } catch (e) {
        if (e instanceof DriveFault && e.kind === "credential") await this.markFault(this.db, prior, e.kind);
        throw e;
      }
    }
    const secret = refresh;
    const saved = await this.db.transaction(async (tx) => {
      await actor(tx, staff.id);
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([staff.id, tokens.account])},0))`,
      );
      const [old] = await tx.select().from(c).where(and(eq(c.staffId, staff.id), eq(c.account, tokens.account)))
        .for("update");
      if (old?.id !== prior?.id || (old && prior && !sameGrant(old, prior))) {
        throw conflict("계정 연결 상태가 바뀌었습니다. 다시 연결해 주세요.");
      }
      const id = old?.id ?? randomUUID(), identity = { id, staffId: staff.id, account: tokens.account };
      const active = !!old?.folder && old.state !== "folder";
      const values = {
        email: tokens.email,
        ...encryptRefresh(cfg, identity, secret),
        revokeResult: null,
        disconnectedAt: null,
        state: active ? "active" as const : "folder" as const,
      };
      if (old) await tx.update(c).set(values).where(eq(c.id, id));
      else {await tx.insert(c).values({
          ...identity,
          ...values,
          label: "내 드라이브 " + digest(tokens.account).slice(0, 6),
          audience: "private",
        });}
      if (active) await resume(tx, id, old!.folder!, this.now());
      return { id, needsRoot: !old?.folder, result: active ? "connected" : "folder" };
    });
    if (saved.needsRoot) {
      try {
        await this.setFolder(staff, saved.id, null);
        saved.result = "connected";
      } catch (e) {
        if (!(e instanceof DriveFault)) throw e;
        saved.result = e.kind === "credential" ? "reconnect" : "folder";
      }
    }
    return { id: saved.id, result: saved.result };
  }

  private async markFault(db: JobDb, row: Connection, kind: "folder" | "credential") {
    await db.transaction(async (tx) => {
      const live = await connection(tx, row.id);
      if (
        !sameGrant(live, row) || live.state === "disconnected" ||
        kind === "folder" && (live.folder !== row.folder || live.state === "reconnect")
      ) return;
      await tx.update(c).set({ state: kind === "folder" ? "folder" : "reconnect" }).where(eq(c.id, row.id));
    });
  }

  // Network calls use an authorization snapshot. A replacement consent or revocation wins before its result is used.
  private async access(db: JobDb, row: Connection) {
    const cfg = this.cfg();
    let refresh, tokens;
    try {
      refresh = decryptRefresh(cfg, row);
      tokens = await this.google.tokens(cfg, { grant_type: "refresh_token", refresh_token: refresh });
    } catch (e) {
      if (e instanceof DriveFault && e.kind === "credential") await this.markFault(db, row, "credential");
      throw e;
    }
    await db.transaction(async (tx) => {
      await actor(tx, row.staffId);
      const live = await connection(tx, row.id);
      checkGrant(live, row);
      if (row.keyVersion !== cfg.current || tokens.refresh_token) {
        const secrets = encryptRefresh(cfg, row, tokens.refresh_token ?? refresh);
        await tx.update(c).set(secrets).where(eq(c.id, row.id));
        Object.assign(row, secrets);
      }
    });
    return tokens.access_token;
  }

  private async own(staff: Staff, id: string) {
    this.cfg();
    const row = await this.db.transaction(async (tx) => {
      await actor(tx, staff.id);
      const row = await connection(tx, id);
      if (row.staffId !== staff.id) throw denied();
      checkGrant(row, row);
      return row;
    });
    return { row, token: await this.access(this.db, row) };
  }
  private commitOwned<T>(row: Connection, work: (tx: Tx, live: Connection) => Promise<T>) {
    return this.db.transaction(async (tx) => {
      await actor(tx, row.staffId);
      const live = await connection(tx, row.id);
      checkGrant(live, row);
      return work(tx, live);
    });
  }
  async picker(staff: Staff, id: string) {
    const cfg = this.cfg();
    const { token } = await this.own(staff, id);
    return { accessToken: token, key: cfg.picker, appId: cfg.project };
  }
  async edit(staff: Staff, id: string, label: string, audience: "private" | "team") {
    this.cfg();
    await this.db.transaction(async (tx) => {
      const me = await actor(tx, staff.id), row = await connection(tx, id);
      if (row.staffId !== staff.id || (audience === "team" && me.role !== "owner")) throw denied();
      await tx.update(c).set({ label, audience }).where(eq(c.id, id));
    });
  }
  async setFolder(staff: Staff, id: string, folderId: string | null) {
    if (folderId && !allowPickedFolder) throw denied();
    const { row, token } = await this.own(staff, id);
    try {
      let folder = folderId ?? row.root;
      let name = "";
      if (folder) {
        try {
          name = await this.google.folder(token, folder);
        } catch (e) {
          if (folderId || !(e instanceof DriveFault) || e.kind !== "folder") throw e;
          folder = null;
        }
      }
      if (!folder) {
        // Reserve before creating so retries can reconcile a lost folder-create response by ID.
        const proposed = row.root && !row.folder ? row.root : await this.google.generate(token);
        folder = await this.commitOwned(row, async (tx, live) => {
          if (live.root !== row.root && live.root) return live.root;
          await tx.update(c).set({ root: proposed }).where(eq(c.id, id));
          return proposed;
        });
        try {
          await this.google.makeRoot(token, folder);
        } catch (e) {
          if (e instanceof DriveFault && e.kind === "forbidden") throw new DriveFault("folder");
          if (!(e instanceof DriveFault) || e.kind !== "exists") throw e;
          await this.google.folder(token, folder);
        }
        name = "심다 ERP";
      }
      const checkedFolder = folder;
      return await this.commitOwned(row, async (tx, live) => {
        if (live.folder !== row.folder) throw conflict("저장 폴더가 바뀌었습니다. 다시 선택해 주세요.");
        await tx.update(c).set({ folder: checkedFolder, folderName: name, state: "active" }).where(
          eq(c.id, id),
        );
        await resume(tx, id, checkedFolder, this.now());
        return { ok: true };
      });
    } catch (e) {
      if (folderId === null && e instanceof DriveFault && e.kind === "folder") {
        await this.markFault(this.db, row, "folder");
      }
      throw e;
    }
  }
  async disconnect(staff: Staff, id: string) {
    const cfg = this.cfg();
    const stopped = await this.db.transaction(async (tx) => {
      await actor(tx, staff.id);
      const row = await connection(tx, id);
      if (row.staffId !== staff.id) throw denied();
      if (row.state === "disconnected") return { row, at: null };
      const at = this.now();
      await tx.update(c).set({
        state: "disconnected",
        disconnectedAt: at,
        audience: "private",
        ...noSecrets,
        revokeResult: "unconfirmed",
      }).where(eq(c.id, id));
      await tx.update(copies).set({ state: "paused", errorClass: "disconnected" }).where(
        and(eq(copies.connectionId, id), ne(copies.state, "stored")),
      );
      await tx.update(dest).set({ connectionId: null, folder: null, folderName: null }).where(
        eq(dest.connectionId, id),
      );
      return { row, at };
    });
    if (!stopped.at) return { result: stopped.row.revokeResult };
    try {
      await this.google.revoke(decryptRefresh(cfg, stopped.row));
    } catch {
      return { result: "unconfirmed" };
    }
    await this.db.update(c).set({ revokeResult: "revoked" }).where(
      and(eq(c.id, id), eq(c.state, "disconnected"), eq(c.disconnectedAt, stopped.at)),
    );
    return { result: "revoked" };
  }
  async attachments(staff: Staff, entity: Target, id: string) {
    if (!this.config()) return [];
    return this.db.transaction(async (tx) => {
      await target(tx, entity, id, staff, false);
      const rows = await tx.select({
        id: links.id,
        name: links.name,
        url: links.url,
        archived: links.archivedAt,
        label: c.label,
        audience: c.audience,
        createdBy: links.createdBy,
      }).from(links)
        .innerJoin(c, eq(c.id, links.connectionId)).where(
          and(eq(links.entity, entity), eq(links.entityId, id)),
        );
      return rows.map((r) => ({
        id: r.id,
        name: publicLabel(r.name),
        url: r.url,
        account: r.createdBy === staff.id || r.audience === "team" ? publicLabel(r.label) : "개인 드라이브",
        archived: !!r.archived,
        canArchive: r.createdBy === staff.id || staff.role === "owner",
      }));
    }).catch((e) => {
      if (isMissingTable(e)) return [];
      throw e;
    });
  }
  async attach(staff: Staff, entity: Target, id: string, connectionId: string, file: string) {
    this.cfg();
    await this.db.transaction(async (tx) => target(tx, entity, id, await actor(tx, staff.id), "attach"));
    const { row, token } = await this.own(staff, connectionId);
    const m = fileLink(await this.google.metadata(token, file));
    return this.commitOwned(row, async (tx) => {
      await target(tx, entity, id, await actor(tx, staff.id), "attach");
      const [prior] = await tx.select().from(links).where(
        and(
          eq(links.connectionId, row.id),
          eq(links.entity, entity),
          eq(links.entityId, id),
          eq(links.fileId, file),
        ),
      );
      if (prior) await tx.update(links).set({ ...m, archivedAt: null }).where(eq(links.id, prior.id));
      else await tx.insert(links).values({ ...m, connectionId, entity, entityId: id, createdBy: staff.id });
      return { ok: true };
    });
  }
  async archiveLink(staff: Staff, entity: Target, id: string, linkId: string) {
    this.cfg();
    await this.db.transaction(async (tx) => {
      const me = await actor(tx, staff.id);
      await target(tx, entity, id, me, true);
      const [link] = await tx.select().from(links).where(
        and(eq(links.id, linkId), eq(links.entity, entity), eq(links.entityId, id)),
      );
      if (!link) throw missing();
      if (link.createdBy !== me.id && me.role !== "owner") throw denied();
      await tx.update(links).set({ archivedAt: this.now() }).where(eq(links.id, link.id));
    });
  }
  async destination(staff: Staff, id: string) {
    this.cfg();
    return this.db.transaction(async (tx) => {
      const r = await assignment(tx, id);
      const [selection] = await tx.select({
        connectionId: dest.connectionId,
        owner: c.staffId,
        audience: c.audience,
        role: erpStaff.role,
        active: erpStaff.active,
        folderName: dest.folderName,
      })
        .from(dest).innerJoin(c, eq(c.id, dest.connectionId)).innerJoin(erpStaff, eq(erpStaff.id, c.staffId))
        .where(eq(dest.revisionId, id));
      const history = await tx.select({
        kind: files.kind,
        state: copies.state,
        errorClass: copies.errorClass,
        label: c.label,
        owner: c.staffId,
        audience: c.audience,
        role: erpStaff.role,
        active: erpStaff.active,
      }).from(copies)
        .innerJoin(files, eq(files.id, copies.documentId)).innerJoin(c, eq(c.id, copies.connectionId))
        .innerJoin(erpStaff, eq(erpStaff.id, c.staffId)).where(eq(files.revisionId, id));
      const mine = staff.role === "owner" || r.assignedTo === staff.id;
      const visible = selection &&
        (selection.owner === staff.id ||
          (selection.audience === "team" && selection.role === "owner" && selection.active));
      return {
        connectionId: mine && visible ? selection.connectionId : null,
        hasDestination: !!selection,
        folderName: mine && visible ? publicLabel(selection.folderName ?? "") : null,
        editable: !r.archived &&
          (staff.role === "owner" || (!r.frozen && !r.terms.useSeal && r.latest === r.revision && mine)),
        copies: history.filter((v) =>
          mine && (v.owner === staff.id || (v.audience === "team" && v.role === "owner" && v.active))
        ).map((v) => ({
          kind: v.kind,
          state: v.state,
          quota: v.errorClass === "quota",
          label: publicLabel(v.label),
        })),
      };
    });
  }
  async selectDestination(staff: Staff, id: string, connectionId: string | null) {
    this.cfg();
    await this.db.transaction(async (tx) => {
      const me = await actor(tx, staff.id);
      if (connectionId) {
        const [account] = await tx.select({ staff: c.staffId }).from(c).where(eq(c.id, connectionId));
        if (!account) throw missing();
        await actor(tx, account.staff, account.staff !== me.id);
      }
      const row = connectionId ? await connection(tx, connectionId) : null;
      await tx.select({ id: revisions.id }).from(revisions).where(eq(revisions.id, id)).for("update");
      const r = await assignment(tx, id);
      if (
        r.archived ||
        (me.role !== "owner" &&
          (r.frozen || r.latest !== r.revision || r.assignedTo !== me.id || r.terms.useSeal))
      ) throw denied();
      if (row) { if (!canUse(row, me) || row.state !== "active" || !row.folder) throw denied(); }
      const [prior] = await tx.select().from(dest).where(eq(dest.revisionId, id));
      const values = {
        staffId: staff.id,
        connectionId,
        folder: row?.folder ?? null,
        folderName: row?.folderName ?? null,
      };
      if (prior) await tx.update(dest).set(values).where(eq(dest.revisionId, id));
      else await tx.insert(dest).values({ revisionId: id, ...values });
      // Only an explicit selection restarts paused or uncertain copies; the reserved Drive ID survives.
      if (row?.folder) {
        const ids = await tx.select({ id: files.id }).from(files).where(eq(files.revisionId, id));
        if (ids.length) {
          await tx.update(copies).set({ state: "pending", due: this.now(), errorClass: null, attempts: 0 })
            .where(and(
              eq(copies.connectionId, row.id),
              eq(copies.folder, row.folder),
              inArray(
                copies.documentId,
                ids.map((v) => v.id),
              ),
              inArray(copies.state, ["paused", "review"]),
            ));
        }
      }
    });
  }
  private async enqueue(tx: Tx, revisionId?: string, signedOnly = false) {
    const pending = await tx.select({
      documentId: files.id,
      connectionId: dest.connectionId,
      folder: dest.folder,
      hash: files.sha256Sum,
    }).from(dest)
      .innerJoin(files, eq(files.revisionId, dest.revisionId)).innerJoin(c, eq(c.id, dest.connectionId))
      .leftJoin(
        copies,
        and(eq(copies.documentId, files.id), eq(copies.connectionId, c.id), eq(copies.folder, dest.folder)),
      )
      .where(
        and(
          isNull(copies.id),
          signedOnly ? eq(files.kind, "signed") : undefined,
          eq(c.state, "active"),
          revisionId ? eq(dest.revisionId, revisionId) : undefined,
        ),
      ).orderBy(asc(files.createdAt), asc(files.id)).limit(8);
    for (const p of pending) {
      await tx.insert(copies).values({
        documentId: p.documentId,
        connectionId: p.connectionId!,
        folder: p.folder!,
        hash: Buffer.from(p.hash!).toString("hex"),
        state: "pending",
        attempts: 0,
        due: this.now(),
      }).onConflictDoNothing();
    }
  }
  private async ready(tx: Tx, id: string) {
    const [hint] = await tx.select({ connection: copies.connectionId, staff: c.staffId }).from(copies)
      .innerJoin(c, eq(c.id, copies.connectionId)).where(eq(copies.id, id));
    if (!hint) return;
    // 직원 비활성 트리거와 같은 순서로 직원과 연결을 잠근다.
    const [owner] = await tx.select().from(erpStaff).where(eq(erpStaff.id, hint.staff)).for("share");
    const row = await connection(tx, hint.connection);
    const [job] = await tx.select().from(copies).where(eq(copies.id, id)).for("update");
    if (!job || !["pending", "uploading"].includes(job.state) || Date.parse(job.due) > +this.clock()) return;
    const [source] = await tx.select({
      kind: files.kind,
      revisionId: files.revisionId,
      number: quotes.quoteNo,
      revision: revisions.revision,
      terms: revisions.terms,
      assigned: ops.assignedTo,
      selected: dest.connectionId,
      selector: dest.staffId,
      folder: dest.folder,
      contractStaff: signContracts.assignedTo,
    }).from(files)
      .innerJoin(revisions, eq(revisions.id, files.revisionId)).innerJoin(
        quotes,
        eq(quotes.id, revisions.quoteId),
      )
      .innerJoin(ops, eq(ops.id, quotes.opportunityId)).innerJoin(dest, eq(dest.revisionId, files.revisionId))
      .leftJoin(signContracts, eq(signContracts.revisionId, revisions.id)).where(eq(files.id, job.documentId))
      .for("share", { of: dest });
    const pause = async (errorClass: string) => {
      await tx.update(copies).set({ state: "paused", errorClass }).where(eq(copies.id, id));
    };
    if (
      !source || source.selected !== row.id || source.folder !== job.folder ||
      (row.staffId !== source.selector && row.folder !== job.folder) || row.state !== "active"
    ) {
      await pause(
        row.state === "reconnect" ? "credential" : row.state === "folder" ? "folder" : "destination",
      );
      return;
    }
    if (!owner?.active || owner.archivedAt) {
      await tx.update(c).set({ state: "reconnect" }).where(eq(c.id, row.id));
      await pause("credential");
      return;
    }
    const [selector] = await tx.select().from(erpStaff).where(eq(erpStaff.id, source.selector)).for("share");
    if (
      !selector?.active || selector.archivedAt || (!canUse(row, selector)) ||
      (row.staffId !== selector.id && owner.role !== "owner") ||
      (selector.role !== "owner" &&
        (source.terms.useSeal ||
          (source.kind === "signed" ? source.contractStaff : source.assigned) !== selector.id))
    ) {
      await pause("permission");
      return;
    }
    return { row, job, source };
  }
  async reserveReport(tx: Tx, reportId: string, connectionId: string, me: Staff, hash: string) {
    if (!this.config()) return;
    const [row] = await tx.select().from(c).where(eq(c.id, connectionId)).for("update");
    if (!row) return;
    const [owner] = await tx.select().from(erpStaff).where(eq(erpStaff.id, row.staffId));
    if (!canUse(row, me) || row.staffId !== me.id && owner?.role !== "owner") return;
    if (!row.folder || row.state !== "active" || !owner?.active || owner.archivedAt) return;
    await tx.insert(visitDriveCopies).values({
      reportId,
      hash,
      connectionId,
      selectedBy: me.id,
      folder: row.folder,
      state: "pending",
      due: this.now(),
    });
  }
  private async readyReport(tx: Tx, id: string) {
    const [hint] = await tx.select({ connection: visitDriveCopies.connectionId, staff: c.staffId }).from(
      visitDriveCopies,
    ).innerJoin(c, eq(c.id, visitDriveCopies.connectionId)).where(eq(visitDriveCopies.id, id));
    if (!hint) return;
    const [owner] = await tx.select().from(erpStaff).where(eq(erpStaff.id, hint.staff)).for("share");
    const row = await connection(tx, hint.connection);
    const [job] = await tx.select().from(visitDriveCopies).where(eq(visitDriveCopies.id, id)).for("update");
    if (
      !job?.hash || !["pending", "uploading", "paused"].includes(job.state) ||
      Date.parse(job.due) > +this.clock()
    ) return;
    const [source] = await tx.select({
      assigned: erpVisits.assignedTo,
      revision: visitReports.rev,
      purged: visitReports.purgedAt,
    }).from(visitReports).innerJoin(erpVisits, eq(erpVisits.id, visitReports.visitId)).where(
      eq(visitReports.id, job.reportId),
    );
    const [selector] = await tx.select().from(erpStaff).where(eq(erpStaff.id, job.selectedBy)).for("share");
    if (
      !source || source.purged || !owner?.active || owner.archivedAt || !selector?.active ||
      selector.archivedAt || row.state !== "active" || row.folder !== job.folder ||
      !canUse(row, selector) || row.staffId !== selector.id && owner.role !== "owner" ||
      selector.role !== "owner" && selector.id !== source.assigned
    ) {
      await tx.update(visitDriveCopies).set({
        state: "paused",
        errorClass: "permission",
        due: new Date(+this.clock() + 3600000).toISOString(),
      }).where(eq(visitDriveCopies.id, id));
      return;
    }
    return {
      row,
      job: { ...job, documentId: job.reportId, hash: job.hash },
      source: { selector: selector.id, number: "방문보고서", revision: source.revision, kind: "report" },
    };
  }
  async maintainReports(reportId?: string) {
    if (!this.config()) return;
    await this.runLocked(this.db, async (db) => {
      const ids = await db.select({ id: visitDriveCopies.id }).from(visitDriveCopies).where(
        and(
          reportId ? eq(visitDriveCopies.reportId, reportId) : undefined,
          isNotNull(visitDriveCopies.hash),
          inArray(visitDriveCopies.state, ["pending", "uploading", "paused"]),
          lte(visitDriveCopies.due, this.now()),
        ),
      ).orderBy(asc(visitDriveCopies.due)).limit(8);
      for (const r of ids) await this.process(db, r.id, true);
    }, "erp-visit-report-copies");
  }
  private async process(db: JobDb, id: string, report=false) {
    const target=report?visitDriveCopies:copies;
    const ready=async(tx:Tx)=>report?await this.readyReport(tx,id):await this.ready(tx,id);
    const work = await db.transaction((tx) => ready(tx));
    if (!work) return;
    const { row, source, job } = work;
    // Recheck the grant and destination before uploading or applying a result from the network.
    const apply = async (fn?: (tx: Tx, live: Connection) => Promise<unknown>) =>
      db.transaction(async (tx) => {
        const current = await ready(tx);
        if (
          !current || !sameGrant(current.row, row) || current.source.selector !== source.selector ||
          current.job.fileId !== job.fileId
        ) return false;
        if (fn) await fn(tx, current.row);
        return true;
      });
    let posted = false;
    try {
      const [document] = report ? await db.select({pdf:visitReports.pdf}).from(visitReports).where(eq(visitReports.id,job.documentId)) : await db.select({ pdf: files.pdf }).from(files).where(eq(files.id, job.documentId));
      if (!document?.pdf || digest(Buffer.from(document.pdf)) !== job.hash) throw new DriveFault("verify");
      const token = await this.access(db, row);
      if (!job.fileId) {
        const fileId = await this.google.generate(token);
        if (!await apply((tx) => tx.update(target).set({ fileId }).where(eq(target.id, id)))) return;
        job.fileId = fileId;
      }
      const file = job.fileId;
      let remote;
      try {
        remote = await this.google.metadata(token, file);
      } catch (e) {
        if (!(e instanceof DriveFault) || e.kind !== "missing") throw e;
      }
      if (!remote) {
        if (job.state === "uploading") throw new DriveFault("missing");
        await this.google.folder(token, job.folder);
        if (!await apply()) return;
        posted = true;
        try {
          remote = await this.google.upload(
            token,
            file,
            job.folder,
            job.documentId,
            job.hash,
            source.number + "-" + source.revision + "판-" + (report ? "점검" : source.kind === "original" ? "원본" : "서명완료") +
              ".pdf",
            Buffer.from(document.pdf),
          );
        } catch (e) {
          if (e instanceof DriveFault && (e.kind === "forbidden" || e.kind === "missing")) {
            throw new DriveFault("folder");
          }
          throw e;
        }
      }
      await this.google.verify(token, remote, file, job.folder, job.documentId, job.hash);
      await apply((tx) =>
        tx.update(target).set({ state: "stored", checked: this.now(), errorClass: null }).where(
          eq(target.id, id),
        )
      );
    } catch (e) {
      if (!(e instanceof DriveFault)) throw e;
      await apply(async (tx, live) => {
        const notAccepted = e.kind === "missing" && job.state === "uploading";
        // A successful negative receipt check is not another failed upload attempt.
        const attempts = job.attempts + (notAccepted ? 0 : 1);
        let state: Copy["state"] = "review";
        if (e.kind === "folder" || e.kind === "credential") {
          if (e.kind === "credential" || live.folder === job.folder) {
            await tx.update(c).set({ state: e.kind === "credential" ? "reconnect" : "folder" }).where(
              eq(c.id, row.id),
            );
          }
          state = "paused";
        } else if (posted && (e.kind === "unknown" || e.kind === "exists")) {
          state = "uploading"; // Even the final POST gets a receipt check.
        } else if (attempts < 6) {
          if (notAccepted) state = "pending";
          else if (e.kind === "transient" || e.kind === "unknown") state = job.state;
        }
        await tx.update(target).set({
          state,
          attempts,
          errorClass: e.kind,
          due: new Date(+this.clock() + Math.min(60, 2 ** attempts) * 60000).toISOString(),
        }).where(eq(target.id, id));
      });
    }
  }
  async enqueueSigned(requestId: string) {
    if (!this.config()) return;
    try {
      await this.db.transaction(async (tx) => {
        const [contract] = await tx.select({ id: signContracts.revisionId }).from(signContracts).where(
          eq(signContracts.requestId, requestId),
        );
        if (contract) await this.enqueue(tx, contract.id, true);
      });
    } catch (e) {
      if (!isMissingTable(e)) throw e;
    }
  }
  async afterFreeze(staff: Staff, id: string) {
    if (!this.config()) return;
    try {
      const selected = await this.db.transaction(async (tx) => {
        const [v] = await tx.select({ connectionId: dest.connectionId }).from(dest).where(
          eq(dest.revisionId, id),
        );
        if (!v?.connectionId) return false;
        const r = await assignment(tx, id);
        if (staff.role !== "owner" && staff.id !== r.assignedTo) throw denied();
        return true;
      });
      if (selected) await this.maintain(id);
    } catch (e) {
      if (!isMissingTable(e)) throw e;
    }
  }
  async maintain(revisionId?: string) {
    if (!this.config()) return;
    try {
      await this.runLocked(this.db, async (db) => {
        const ids = await db.transaction(async (tx) => {
          if (!revisionId) {
            await tx.delete(states).where(lt(states.expires, this.now()));
            const cfg = this.cfg();
            const outdated = await tx.select().from(c).where(
              and(ne(c.keyVersion, cfg.current), inArray(c.state, ["active", "folder"])),
            ).orderBy(asc(c.id)).limit(8).for("update");
            for (const account of outdated) {
              try {
                await tx.update(c).set(encryptRefresh(cfg, account, decryptRefresh(cfg, account))).where(
                  eq(c.id, account.id),
                );
              } catch (e) {
                if (!(e instanceof DriveFault)) throw e;
                await tx.update(c).set({ state: "reconnect" }).where(eq(c.id, account.id));
              }
            }
          }
          await this.enqueue(tx, revisionId);
          return tx.select({ id: copies.id }).from(copies).innerJoin(files, eq(files.id, copies.documentId))
            .where(
              and(
                revisionId ? eq(files.revisionId, revisionId) : undefined,
                inArray(copies.state, ["pending", "uploading"]),
                lte(copies.due, this.now()),
              ),
            ).orderBy(asc(copies.due), asc(copies.id)).limit(8);
        });
        const deadline = Date.now() + 40000;
        for (const { id } of ids) {
          if (Date.now() > deadline) break;
          try {
            await this.process(db, id);
          } catch (e) {
            if (isMissingTable(e)) throw e;
            console.warn("[ERP 드라이브] 사본 처리 보류");
          }
        }
      });
    } catch (e) {
      if (!isMissingTable(e)) throw e;
    }
  }
}
