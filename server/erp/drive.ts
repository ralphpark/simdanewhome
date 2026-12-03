import { randomBytes, randomUUID } from "node:crypto";
import { and, asc, eq, gt, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import {
  driveConnections as c,
  driveCopies as copies,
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
async function target(tx: Tx, type: Target, id: string, staff: Staff, write: boolean) {
  const table =
    { client: erpClients, site: erpSites, opportunity: ops, quote: quotes, contract: signContracts }[type];
  const [row] = await tx.select({ archived: table.archivedAt }).from(table).where(eq(table.id, id)).for(
    "share",
  );
  if (!row) throw missing();
  if (write && row.archived) throw conflict("보관한 대상입니다.");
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
      if (
        (e as { code?: string })?.code === "42P01" ||
        (e as { cause?: { code?: string } })?.cause?.code === "42P01"
      ) return { enabled: false, accounts: [], allowPickedFolder: false };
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
    const saved = await this.db.transaction(async (tx) => {
      await actor(tx, staff.id);
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([staff.id, tokens.account])},0))`,
      );
      const [old] = await tx.select().from(c).where(and(eq(c.staffId, staff.id), eq(c.account, tokens.account)))
        .for("update");
      if (nonce.connectionId && nonce.connectionId !== old?.id) throw denied();
      const id = old?.id ?? randomUUID(), identity = { id, staffId: staff.id, account: tokens.account };
      let refresh = tokens.refresh_token;
      if (!refresh) {
        if (!old || old.state === "disconnected") throw new DriveFault("credential");
        try {
          refresh = decryptRefresh(cfg, old);
          const checked = await this.google.tokens(cfg, {
            grant_type: "refresh_token",
            refresh_token: refresh,
          });
          refresh = checked.refresh_token ?? refresh;
        } catch (e) {
          if (!(e instanceof DriveFault) || e.kind !== "credential") throw e;
          await tx.update(c).set({ state: "reconnect" }).where(eq(c.id, id));
          return null;
        }
      }
      const values = {
        email: tokens.email,
        ...encryptRefresh(cfg, identity, refresh),
        revokeResult: null,
        disconnectedAt: null,
        state: old?.folder && old.state !== "folder" ? "active" as const : "folder" as const,
      };
      if (old) await tx.update(c).set(values).where(eq(c.id, id));
      else {await tx.insert(c).values({
          ...identity,
          ...values,
          label: "내 드라이브 " + digest(tokens.account).slice(0, 6),
          audience: "private",
        });}
      if (old?.folder && values.state === "active") await resume(tx, id, old.folder, this.now());
      return { id, needsFolder: !old?.folder };
    });
    if (!saved) throw new DriveFault("credential");
    if (saved.needsFolder) await this.setFolder(staff, saved.id, null);
    return saved.id;
  }
  private async access(tx: Tx, cfg: DriveConfig, row: Connection) {
    const [staff] = await tx.select({
      active: erpStaff.active,
      archived: erpStaff.archivedAt,
      role: erpStaff.role,
    }).from(erpStaff).where(eq(erpStaff.id, row.staffId)).for("share");
    if (!staff?.active || staff.archived) throw new DriveFault("credential");
    if (row.state === "disconnected" || row.state === "reconnect") throw new DriveFault("credential");
    const refresh = decryptRefresh(cfg, row),
      tokens = await this.google.tokens(cfg, { grant_type: "refresh_token", refresh_token: refresh });
    if (row.keyVersion !== cfg.current || tokens.refresh_token) {
      await tx.update(c).set(encryptRefresh(cfg, row, tokens.refresh_token ?? refresh)).where(eq(c.id, row.id));
    }
    return tokens.access_token;
  }
  private async own<T>(
    staff: Staff,
    id: string,
    work: (tx: Tx, row: Connection, token: string) => Promise<T>,
    folder = false,
  ): Promise<T> {
    const cfg = this.cfg();
    const result = await this.db.transaction(async (tx) => {
      await actor(tx, staff.id);
      const row = await connection(tx, id);
      if (row.staffId !== staff.id) throw denied();
      if (row.state === "disconnected") throw conflict("해제된 계정입니다.");
      try {
        return { value: await work(tx, row, await this.access(tx, cfg, row)) };
      } catch (e) {
        if (!(e instanceof DriveFault)) throw e;
        if (e.kind === "credential" || (folder && e.kind === "folder")) {
          await tx.update(c).set({ state: e.kind === "credential" ? "reconnect" : "folder" }).where(
            eq(c.id, id),
          );
        }
        return { error: e };
      }
    });
    if (result.error) throw result.error;
    return result.value!;
  }
  picker(staff: Staff, id: string) {
    const cfg = this.cfg();
    return this.own(
      staff,
      id,
      async (_tx, _row, token) => ({ accessToken: token, key: cfg.picker, appId: cfg.project }),
    );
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
    return this.own(staff, id, async (tx, row, token) => {
      let folder = folderId ?? row.root, name: string;
      if (folder) {
        try {
          name = await this.google.folder(token, folder);
        } catch (e) {
          if (folderId || !(e instanceof DriveFault) || e.kind !== "folder") throw e;
          folder = null;
        }
      }
      if (!folder) {
        folder = await this.google.generate(token);
        await this.google.makeRoot(token, folder);
        name = "심다 ERP";
      }
      await tx.update(c).set({
        folder,
        folderName: name!,
        state: "active",
        ...(!folderId ? { root: folder } : {}),
      }).where(eq(c.id, id));
      await resume(tx, id, folder, this.now());
      return { ok: true };
    }, true);
  }
  async disconnect(staff: Staff, id: string) {
    const cfg = this.cfg();
    return this.db.transaction(async (tx) => {
      await actor(tx, staff.id);
      const row = await connection(tx, id);
      if (row.staffId !== staff.id) throw denied();
      if (row.state === "disconnected") return { result: row.revokeResult };
      let result = "revoked";
      try {
        await this.google.revoke(decryptRefresh(cfg, row));
      } catch {
        result = "unconfirmed";
      }
      await tx.update(c).set({
        state: "disconnected",
        disconnectedAt: this.now(),
        audience: "private",
        ...noSecrets,
        revokeResult: result,
      })
        .where(eq(c.id, id));
      await tx.update(copies).set({ state: "paused", errorClass: "disconnected" }).where(
        and(eq(copies.connectionId, id), ne(copies.state, "stored")),
      );
      await tx.update(dest).set({ connectionId: null, folder: null, folderName: null }).where(
        eq(dest.connectionId, id),
      );
      return { result };
    });
  }
  async attachments(staff: Staff, entity: Target, id: string) {
    this.cfg();
    return this.db.transaction(async (tx) => {
      await target(tx, entity, id, staff, false);
      const rows = await tx.select({
        id: links.id,
        name: links.name,
        url: links.url,
        archived: links.archivedAt,
        label: c.label,
        owner: c.staffId,
        audience: c.audience,
        role: erpStaff.role,
        active: erpStaff.active,
      }).from(links)
        .innerJoin(c, eq(c.id, links.connectionId)).innerJoin(erpStaff, eq(erpStaff.id, c.staffId)).where(
          and(eq(links.entity, entity), eq(links.entityId, id)),
        );
      return rows.filter((r) =>
        r.owner === staff.id || (r.audience === "team" && r.role === "owner" && r.active)
      ).map((r) => ({
        id: r.id,
        name: publicLabel(r.name),
        url: r.url,
        account: publicLabel(r.label),
        archived: !!r.archived,
        canArchive: r.owner === staff.id || staff.role === "owner",
      }));
    });
  }
  attach(staff: Staff, entity: Target, id: string, connectionId: string, file: string) {
    return this.own(staff, connectionId, async (tx, row, token) => {
      await target(tx, entity, id, staff, true);
      const m = fileLink(await this.google.metadata(token, file));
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
      await target(tx, entity, id, staff, true);
      const [link] = await tx.select().from(links).where(
        and(eq(links.id, linkId), eq(links.entity, entity), eq(links.entityId, id)),
      );
      if (!link) throw missing();
      const row = await connection(tx, link.connectionId);
      if (row.staffId !== staff.id && (staff.role !== "owner" || row.audience !== "team")) throw denied();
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
        ).map((v) => ({ kind: v.kind, state: v.state, label: publicLabel(v.label) })),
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
  private async process(id: string, reserve: boolean) {
    const cfg = this.cfg();
    return this.db.transaction(async (tx) => {
      const [hint] = await tx.select({ connection: copies.connectionId, staff: c.staffId }).from(copies)
        .innerJoin(c, eq(c.id, copies.connectionId)).where(eq(copies.id, id));
      if (!hint) return;
      // 직원 비활성 트리거와 같은 순서로 직원과 연결을 잠근다.
      const [owner] = await tx.select().from(erpStaff).where(eq(erpStaff.id, hint.staff)).for("share");
      const row = await connection(tx, hint.connection);
      const [job] = await tx.select().from(copies).where(eq(copies.id, id)).for("update");
      if (!job || !["pending", "uploading"].includes(job.state) || Date.parse(job.due) > +this.clock()) return;
      if (reserve && job.fileId) return;
      if (!reserve && !job.fileId) return;
      const [source] = await tx.select({
        pdf: files.pdf,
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
      const verifyOnly = job.state === "uploading";
      try {
        const pdf = Buffer.from(source.pdf);
        if (digest(pdf) !== job.hash) throw new DriveFault("verify");
        const token = await this.access(tx, cfg, row);
        if (reserve) {
          const fileId = await this.google.generate(token);
          await tx.update(copies).set({ fileId }).where(eq(copies.id, id));
          return;
        }
        const file = job.fileId!;
        let remote;
        try {
          remote = await this.google.metadata(token, file);
        } catch (e) {
          if (!(e instanceof DriveFault) || e.kind !== "missing") throw e;
        }
        if (!remote) {
          if (verifyOnly) throw new DriveFault("verify");
          await this.google.folder(token, job.folder);
          remote = await this.google.upload(
            token,
            file,
            job.folder,
            job.documentId,
            job.hash,
            source.number + "-" + source.revision + "판-" + (source.kind === "original" ? "원본" : "서명완료") +
              ".pdf",
            pdf,
          );
        }
        await this.google.verify(token, remote, file, job.folder, job.documentId, job.hash);
        await tx.update(copies).set({ state: "stored", checked: this.now(), errorClass: null }).where(
          eq(copies.id, id),
        );
      } catch (e) {
        if (!(e instanceof DriveFault)) throw e;
        const attempts = job.attempts + 1;
        if (e.kind === "credential" || e.kind === "folder") {
          await tx.update(c).set({ state: e.kind === "credential" ? "reconnect" : "folder" }).where(
            eq(c.id, row.id),
          );
          await pause(e.kind);
          return;
        }
        let state: Copy["state"] = "review";
        if (e.kind === "transient" && attempts < 6) state = job.state;
        else if ((e.kind === "unknown" || e.kind === "exists") && job.fileId && !verifyOnly) {
          state = "uploading";
        }
        await tx.update(copies).set({
          state,
          attempts,
          errorClass: e.kind,
          due: new Date(+this.clock() + Math.min(60, 2 ** attempts) * 60000).toISOString(),
        }).where(eq(copies.id, id));
      }
    });
  }
  async afterSigning(requestId: string) {
    if (!this.config()) return;
    const [contract] = await this.db.select({ id: signContracts.revisionId }).from(signContracts).where(
      eq(signContracts.requestId, requestId),
    );
    if (contract) await this.maintain(contract.id);
  }
  async afterFreeze(staff: Staff, id: string) {
    if (!this.config()) return;
    await this.db.transaction(async (tx) => {
      const r = await assignment(tx, id);
      if (staff.role !== "owner" && staff.id !== r.assignedTo) throw denied();
    });
    await this.maintain(id);
  }
  async maintain(revisionId?: string) {
    if (!this.config()) return;
    const ids = await this.db.transaction(async (tx) => {
      const lock = await tx.execute<{ locked: boolean }>(
        sql`select pg_try_advisory_xact_lock(hashtextextended('erp-drive-copies',0)) as locked`,
      );
      if (!lock.rows[0]?.locked) return [];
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
      return tx.select({ id: copies.id }).from(copies).innerJoin(files, eq(files.id, copies.documentId)).where(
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
        await this.process(id, true);
        await this.process(id, false);
      } catch {
        console.warn("[ERP 드라이브] 사본 처리 보류");
      }
    }
  }
}
