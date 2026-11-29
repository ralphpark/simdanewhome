import { isIP } from "node:net";
import { randomBytes } from "node:crypto";
import { Router, type ErrorRequestHandler, type Request, type RequestHandler } from "express";
import { z } from "zod";
import { activityEntities, staffRoles } from "../../shared/erp-options";
import { channelInput, clientInput, loginName, passwordInput, safeNote, siteInput, staffNameInput } from "../../shared/erp-validation";
import { hashPassword, matchesBotToken, requireErp, requireOwner } from "./auth";
import { channelsQuery, clientsQuery, ErpStoreError, type BusinessEntity, type ErpStore } from "./store";

const uuid = z.string().uuid("항목 번호를 확인해 주세요.");
const staffInput = z.object({
  name: staffNameInput,
  login: loginName,
  role: z.enum(staffRoles),
}).strict();
const staffPatch = staffInput.omit({ login: true }).extend({ active: z.boolean() }).partial();
const activityQuery = z.object({ entity: z.enum(activityEntities), id: uuid }).strict();
const noteInput = activityQuery.extend({
  entity: z.enum(["client", "site", "channel", "staff"]),
  note: safeNote.refine(value => value.length > 0, "메모를 입력해 주세요."),
});
const loginInput = z.object({ login: loginName, password: z.string().min(1).max(256) }).strict();
const passwordChange = z.object({ currentPassword: z.string().min(1).max(256), newPassword: passwordInput }).strict();
const emptyBody = z.object({}).strict();
type AsyncHandler = (req: Request, res: Parameters<RequestHandler>[1]) => Promise<unknown>;
const handle = (fn: AsyncHandler): RequestHandler => (req, res, next) => { Promise.resolve(fn(req, res)).catch(next); };
const nonempty = <T extends object>(patch: T) => {
  if (!Object.keys(patch).length) throw new ErpStoreError(400, "변경할 내용을 입력해 주세요.");
  return patch;
};
function assertActivityAccess(entity: string, role: string) {
  if ((entity === "auth" || entity === "staff") && role !== "owner") throw new ErpStoreError(403, "대표만 이용할 수 있습니다.");
}

export const workspaceError: ErrorRequestHandler = (err, req, res, _next) => {
  if (res.headersSent) {
    // The generic application handler logs full errors. End a partial ERP response here.
    console.error("[erp]", err?.name, err?.code);
    res.destroy();
    return;
  }
  if (err instanceof z.ZodError) {
    const fields: Record<string, string> = {};
    for (const issue of err.issues) {
      // Zod's default enum and unknown-key messages echo request values. Return fixed messages instead.
      const field = issue.path[0];
      if (typeof field === "string" && !fields[field]) {
        fields[field] = issue.code === "invalid_enum_value" ? "목록에 있는 값을 선택해 주세요."
          : issue.code === "unrecognized_keys" || !/[가-힣]/.test(issue.message) ? "입력값을 확인해 주세요." : issue.message;
      }
    }
    res.status(400).json({ message: "입력한 내용을 확인해 주세요.", fields });
    return;
  }
  if (err instanceof ErpStoreError && err.status < 500) {
    if (err.status === 429 && req.method === "POST" && req.route?.path === "/login") {
      // With express-session's unset:keep, an omitted request session skips both touch and save.
      // The original DB session and browser cookie remain available for subsequent requests.
      delete (req as Partial<Request>).session;
    }
    res.status(err.status).json({ message: err.message, fields: err.fields });
    return;
  }
  if (err?.code === "23503" || err?.cause?.code === "23503") {
    const constraint = String(err.constraint ?? err.cause?.constraint ?? "");
    const fields = constraint.includes("owner_staff_id") ? { ownerStaffId: "담당 직원을 확인해 주세요." }
      : constraint.includes("client_id") ? { clientId: "연결할 거래처를 확인해 주세요." } : undefined;
    res.status(400).json({ message: "연결할 거래처 또는 직원을 확인해 주세요.", fields });
    return;
  }
  // Body-parser attaches the original body to its errors, and DB errors may include parameters.
  const status = err?.status === 413 ? 413 : err?.status === 400 ? 400 : 500;
  if (status === 500) console.error("[erp]", err?.name, err?.code);
  res.status(status).json({ message: status === 500 ? "요청을 처리하지 못했습니다." : "요청 본문을 확인해 주세요." });
};

// IPv6 compression and IPv4-mapped forms must not create extra rate-limit buckets.
export function loginIp(value: string | undefined) {
  if (!value || !isIP(value)) return null;
  if (isIP(value) === 4) return value;
  const canonical = new URL("http://[" + value.split("%")[0] + "]").hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(canonical);
  if (!mapped) return canonical;
  const high = parseInt(mapped[1], 16);
  const low = parseInt(mapped[2], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

function rotateSession(req: Request) {
  return new Promise<void>((resolve, reject) => req.session.regenerate(err => err ? reject(err) : resolve()));
}
function saveSession(req: Request) {
  return new Promise<void>((resolve, reject) => req.session.save(err => err ? reject(err) : resolve()));
}

export function createErpRouter(store: ErpStore, env: { ERP_BOT_TOKEN?: string } = { ERP_BOT_TOKEN: process.env.ERP_BOT_TOKEN }) {
  const router = Router();
  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && !req.is("application/json")) {
      res.status(415).json({ message: "application/json 형식으로 요청해 주세요." });
      return;
    }
    next();
  });
  router.use("/bot", (req, res, next) => {
    if (!matchesBotToken(req.get("Authorization"), env.ERP_BOT_TOKEN)) {
      res.status(401).json({ message: "봇 인증이 필요합니다." });
      return;
    }
    next();
  });
  router.get("/bot/clients", handle(async (req, res) => {
    const { q } = z.object({ q: z.string().trim().min(2).max(100) }).strict().parse(req.query);
    res.json(await store.botClients(q));
  }));
  router.get("/bot/channels", handle(async (_req, res) => res.json(await store.botChannels())));
  router.get("/bot/clients/summary", handle(async (_req, res) => res.json(await store.botClientSummary())));
  router.post("/login", handle(async (req, res) => {
    const { login, password } = loginInput.parse(req.body);
    const ip = loginIp(req.ip);
    const staff = await store.authenticate(login, password, ip);
    if (!staff) throw new ErpStoreError(401, "로그인 정보를 확인해 주세요. 5회 실패 시 15분간 잠깁니다.");
    const isAdmin = req.session.isAdmin;
    await rotateSession(req);
    if (isAdmin) req.session.isAdmin = true;
    req.session.erpStaffId = staff.id;
    req.session.erpAt = Date.now();
    await saveSession(req);
    res.json(staff);
  }));
  router.use(requireErp(store));
  router.post("/logout", handle(async (req, res) => {
    emptyBody.parse(req.body);
    const isAdmin = req.session.isAdmin;
    await rotateSession(req);
    if (isAdmin) { req.session.isAdmin = true; await saveSession(req); }
    res.json({ success: true });
  }));
  router.get("/me", (_req, res) => res.json(res.locals.erpStaff));
  router.post("/me/password", handle(async (req, res) => {
    const { currentPassword, newPassword } = passwordChange.parse(req.body);
    await store.changePassword(res.locals.erpStaff.id, currentPassword, await hashPassword(newPassword), req.sessionID);
    res.json({ success: true });
  }));
  router.get("/staff/options", handle(async (_req, res) => res.json(await store.staffOptions())));
  router.use("/staff", requireOwner);
  router.get("/staff", handle(async (_req, res) => res.json(await store.listStaff())));
  router.post("/staff", handle(async (req, res) => {
    const input = staffInput.parse(req.body);
    const temporaryPassword = randomBytes(18).toString("base64url");
    const staff = await store.createStaff(input, await hashPassword(temporaryPassword), res.locals.erpStaff.id);
    res.json({ staff, temporaryPassword });
  }));
  router.patch("/staff/:id", handle(async (req, res) => {
    res.json(await store.updateStaff(uuid.parse(req.params.id), nonempty(staffPatch.parse(req.body)), res.locals.erpStaff.id));
  }));
  router.post("/staff/:id/reset-password", handle(async (req, res) => {
    const id = uuid.parse(req.params.id);
    emptyBody.parse(req.body);
    const temporaryPassword = randomBytes(18).toString("base64url");
    const staff = await store.resetPassword(id, await hashPassword(temporaryPassword), res.locals.erpStaff.id);
    res.json({ staff, temporaryPassword });
  }));

  router.get("/clients", handle(async (req, res) => res.json(await store.listClients(clientsQuery.parse(req.query)))));
  router.get("/channels", handle(async (req, res) => res.json(await store.listChannels(channelsQuery.parse(req.query)))));
  router.get("/clients/:id", handle(async (req, res) => res.json(await store.clientDetail(uuid.parse(req.params.id)))));
  router.get("/sites/:id", handle(async (req, res) => res.json(await store.getRecord("site", uuid.parse(req.params.id)))));
  router.get("/channels/:id", handle(async (req, res) => res.json(await store.getRecord("channel", uuid.parse(req.params.id)))));
  router.post("/clients", handle(async (req, res) =>
    res.json(await store.createRecord({ entity: "client", data: clientInput.parse(req.body) }, res.locals.erpStaff.id))));
  router.post("/sites", handle(async (req, res) =>
    res.json(await store.createRecord({ entity: "site", data: siteInput.parse(req.body) }, res.locals.erpStaff.id))));
  router.post("/channels", handle(async (req, res) =>
    res.json(await store.createRecord({ entity: "channel", data: channelInput.parse(req.body) }, res.locals.erpStaff.id))));
  router.patch("/clients/:id", handle(async (req, res) =>
    res.json(await store.updateRecord(uuid.parse(req.params.id), { entity: "client", data: nonempty(clientInput.partial().parse(req.body)) }, res.locals.erpStaff.id))));
  router.patch("/sites/:id", handle(async (req, res) =>
    res.json(await store.updateRecord(uuid.parse(req.params.id), { entity: "site", data: nonempty(siteInput.omit({ clientId: true }).partial().parse(req.body)) }, res.locals.erpStaff.id))));
  router.patch("/channels/:id", handle(async (req, res) =>
    res.json(await store.updateRecord(uuid.parse(req.params.id), { entity: "channel", data: nonempty(channelInput.partial().parse(req.body)) }, res.locals.erpStaff.id))));
  for (const entity of ["client", "site", "channel"] satisfies BusinessEntity[]) {
    for (const action of ["archive", "restore"]) {
      router.post(`/${entity}s/:id/${action}`, handle(async (req, res) => {
        emptyBody.parse(req.body);
        res.json(await store.archiveRecord(entity, uuid.parse(req.params.id), action === "archive", res.locals.erpStaff.id));
      }));
    }
  }
  router.get("/activity", handle(async (req, res) => {
    const { entity, id } = activityQuery.parse(req.query);
    assertActivityAccess(entity, res.locals.erpStaff.role);
    res.json(await store.activity(entity, id));
  }));
  router.post("/activity/note", handle(async (req, res) => {
    const { entity, id, note } = noteInput.parse(req.body);
    assertActivityAccess(entity, res.locals.erpStaff.role);
    await store.note(entity, id, note, res.locals.erpStaff.id);
    res.json({ success: true });
  }));
  router.use((_req, res) => res.status(404).json({ message: "ERP 경로를 찾을 수 없습니다." }));
  router.use(workspaceError);
  return router;
}
