import {costRoutes} from "./cost-routes";
import {extraRoutes} from "./visit-extra-routes";
import {serviceRequestRoutes} from "./service-request-routes";
import {reportRoutes} from "./visit-report-routes";
import { driveCallback, driveRoutes } from "./drive-routes";
import {subscriptionRoutes,subscriptionBotRoutes} from "./subscription-routes";
import {quoteWebRoutes,quoteBotRoutes} from "./quote-routes";
import {visitRuleRoutes} from "./visit-rule-routes";
import {visitRoutes,visitBotRoutes} from "./visit-routes";
import {crmWebRoutes, crmBotRoutes} from "./crm-routes";
import { toolReads } from "./tool-reads";
import { depositSource, slackBankPreview } from "../../shared/erp-slack-bank";
import { paypleWebRoutes, paypleBotRoutes } from "./payple-routes";
import {allocationInput,releaseInput,classifyInput,historyInput,settingsInput,depositQuery,financeQuery} from "../../shared/erp-payments";
import { bankFilters, bankInput, bankReviewChoices } from "../../shared/erp-bank";
import { draftPreviewInput, interactionInput } from "../../shared/erp-slack-billing";
import { deliveryInput, snapshotSummary } from "./slack-billing";
import { createBillInput, patchBillInput, requestInput, decisionInput, actionInput, reviewInput } from "./billing-domain";
import { loginIp } from "./auth";
import { randomBytes } from "node:crypto";
import { Router, type ErrorRequestHandler, type Request, type RequestHandler } from "express";
import { z } from "zod";
import { billsQuery, botBillsQuery } from "./bill-reads";
import { staffRoles } from "../../shared/erp-options";
import { activityNoteInput, channelInput, channelPatch, clientInput, clientPatch, loginName, passwordInput, siteInput, sitePatch, slackUserId, staffNameInput, storedNote } from "../../shared/erp-validation";
import { hashPassword, matchesBotToken, requireErp, requireOwner } from "./auth";
import { channelsQuery, clientsQuery, ErpStoreError, type BusinessEntity, type ErpStore, type WriteActor } from "./store";

const uuid = z.string().uuid("항목 번호를 확인해 주세요.");
const staffInput = z.object({
  name: staffNameInput,
  login: loginName,
  slackUserId: slackUserId.nullish(),
  role: z.enum(staffRoles),
}).strict();
const staffPatch = staffInput.omit({ login: true }).extend({ active: z.boolean() }).partial();
const activityQuery = z.object({ entity: z.enum(["client","site","channel","staff","auth","bill","bank_import","opportunity","task","quote"]), id: uuid }).strict();
const noteInput = activityQuery.extend({
  entity: z.enum(["client", "site", "channel", "staff", "bill", "opportunity", "task","quote"]),
  note: activityNoteInput,
});
const loginInput = z.object({ login: loginName, password: z.string().min(1).max(256) }).strict();
const passwordChange = z.object({ currentPassword: z.string().min(1).max(256), newPassword: passwordInput }).strict();
const bankPage = z.object({ page: z.coerce.number().int().min(1).max(100000).default(1) }).strict();
const bankConfirmation = bankInput.extend({ token: z.string().min(1).max(200) });
const emptyBody = z.object({}).strict();
type AsyncHandler = (req: Request, res: Parameters<RequestHandler>[1]) => Promise<unknown>;
const handle = (fn: AsyncHandler): RequestHandler => (req, res, next) => { Promise.resolve(fn(req, res)).catch(next); };
const nonempty = <T extends object>(patch: T) => {
  if (!Object.keys(patch).length) throw new ErpStoreError(400, "변경할 내용을 입력해 주세요.");
  return patch;
};
function assertActivityAccess(entity: string, role: string) {
  if ((entity === "auth" || entity === "staff" || entity === "bank_import") && role !== "owner") throw new ErpStoreError(403, "대표만 이용할 수 있습니다.");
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
  if (err instanceof ErpStoreError && (err.status < 500 || err.status === 503)) {
    if (err.status === 429 && req.method === "POST" && req.route?.path === "/login") {
      // With express-session's unset:keep, an omitted request session skips both touch and save.
      // The original DB session and browser cookie remain available for subsequent requests.
      delete (req as Partial<Request>).session;
    }
    res.status(err.status).json({ message: err.message, fields: err.fields });
    return;
  }
  const dbError = err?.cause ?? err;
  const extraConflict: Record<string, string> = {
    erp_extra_bill_fixed: "방문에 배부된 원 청구 줄과 공급월을 유지해 주세요.",
    erp_extra_one_correction: "원본 줄에 이미 정정이 있습니다.",
    erp_visit_extras_pkey: "이미 등록된 추가 작업 번호입니다.",
    erp_visit_extras_creation_key_key: "이미 사용한 추가 작업 요청 키입니다.",
    erp_visit_extras_bill_id_bill_line_no_key: "이미 다른 작업에 배부된 청구 줄입니다.",
    erp_check_extra_source: "추가 작업의 현장·담당·공급월과 원 청구 줄을 다시 확인해 주세요.",
  };
  if (["23505", "23514"].includes(dbError?.code) && Object.hasOwn(extraConflict, dbError.constraint)) {
    res.status(409).json({ message: extraConflict[dbError.constraint] });
    return;
  }
  if (dbError?.code === "23505" && dbError.constraint === "erp_staff_slack_user_id_idx") {
    res.status(409).json({ message: "이미 다른 직원과 연결된 슬랙 사용자 ID입니다.", fields: { slackUserId: "기존 직원의 연결을 먼저 해제해 주세요." } });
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
export { loginIp } from "./auth";

function rotateSession(req: Request) {
  return new Promise<void>((resolve, reject) => req.session.regenerate(err => err ? reject(err) : resolve()));
}
function saveSession(req: Request) {
  return new Promise<void>((resolve, reject) => req.session.save(err => err ? reject(err) : resolve()));
}

export function createErpRouter(store: ErpStore, env: { ERP_BOT_TOKEN?: string; ERP_SLACK_TEAM_ID?:string } = { ERP_BOT_TOKEN: process.env.ERP_BOT_TOKEN, ERP_SLACK_TEAM_ID:process.env.ERP_SLACK_TEAM_ID }) {
  const router = Router();
  const reads = toolReads(store);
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
  router.use("/bot/payple", paypleBotRoutes(store));
  async function linked(value: unknown, owner = false) {
    const user = slackUserId.safeParse(value);
    const staff = user.success && await store.linkedStaff(user.data);
    if (!staff) throw new ErpStoreError(403, "연결된 활성 ERP 직원만 이용할 수 있습니다.");
    if (owner && staff.role !== "owner") throw new ErpStoreError(403, "지정된 대표만 처리할 수 있습니다.");
    return staff;
  }
  router.use("/bot/crm", (req,_res,next)=>{bankTeam(req);next();}, crmBotRoutes(store, linked),quoteBotRoutes(store, linked),subscriptionBotRoutes(store,linked),visitBotRoutes(store,linked));
  const readStaff = (req: Request) => linked(req.get("X-ERP-Slack-User-Id"));
  function bankTeam(req: Request) {
    if (!env.ERP_SLACK_TEAM_ID) {
      throw new ErpStoreError(503, "ERP에 연결할 슬랙 워크스페이스를 설정해 주세요.");
    }
    if (req.get("X-ERP-Slack-Team-Id") !== env.ERP_SLACK_TEAM_ID) {
      throw new ErpStoreError(403, "등록된 슬랙 워크스페이스만 이용할 수 있습니다.");
    }
    return env.ERP_SLACK_TEAM_ID;
  }
  router.post(
    "/bot/bank/imports/preview",
    handle(async (req, res) => {
      const team = bankTeam(req);
      const staff = await linked(req.body?.slackUserId);
      const { slackUserId: user, ...input } = slackBankPreview.extend({ slackUserId }).parse(req.body);
      const session = "slack/" + team + "/" + user;
      if (input.source.team !== team) throw new ErpStoreError(403, "다른 워크스페이스의 파일입니다.");
      res.json(await store.bank.imports.slackPreview(staff, input, session));
    }),
  );
  router.post(
    "/bot/bank/imports/confirm",
    handle(async (req, res) => {
      const team = bankTeam(req);
      const staff = await linked(req.body?.slackUserId);
      const { slackUserId: user, ticket } = z.object({ slackUserId, ticket: z.string().min(1).max(3500000) })
        .strict().parse(req.body);
      const result = await store.bank.imports.slackConfirm(staff, ticket, "slack/" + team + "/" + user);
      const pending = "status" in result && result.status === "pending";
      res.json({success:true, ...result, ...(pending && {reviewOwner:await store.bank.reviewOwner()})});
    }),
  );
  router.get(
    "/bot/deposits/:id/payers",
    handle(async (req, res) => {
      bankTeam(req);
      await readStaff(req);
      res.json(await store.billing.depositPayers(uuid.parse(req.params.id)));
    }),
  );
  router.post("/bot/deposits",handle(async(req,res)=>{
    bankTeam(req);
    const staff=await readStaff(req);
    res.json(await reads.deposits(staff.role,depositQuery.parse(req.body)));
  }));
  router.get("/bot/receivables",handle(async(req,res)=>{
    bankTeam(req);
    await readStaff(req);
    const {month,clientId}=financeQuery.parse(req.query);
    const {bills,clients,...summary}=await reads.finance(month,clientId);
    res.json({...summary,clients:clients.slice(0,20),hasMore:clients.length>20});
  }));
  router.get("/bot/bills", handle(async (req, res) => {
    const staff = await readStaff(req);
    res.json(await reads.bills(botBillsQuery.parse(req.query),staff.id));
  }));
  router.get("/bot/billing/customer", handle(async (req,res) => {
    await readStaff(req);
    res.json(await store.billing.billingCustomer(z.string().trim().min(1).max(100).parse(req.query.name)));
  }));
  router.post("/bot/bills/draft-preview",handle(async(req,res)=>{
    if (req.body?.deposit !== undefined) bankTeam(req);
    const staff = await linked(req.body?.slackUserId);
    const {slackUserId:user,requestApproval,deposit,...input} = draftPreviewInput.extend({slackUserId,requestApproval:z.boolean().optional(),deposit:depositSource.optional()}).parse(req.body);
    res.json({staffId:staff.id,...await store.billing.draftPreview(staff.id,user,input,requestApproval,deposit)});
  }));
  router.post("/bot/bills",handle(async(req,res)=>{
    const staff = await linked(req.body?.slackUserId);
    const {slackUserId:user,expectedStaffId,fingerprint,...input} = draftPreviewInput.extend({slackUserId,expectedStaffId:uuid,fingerprint:z.string().regex(/^[0-9a-f]{64}$/)}).parse(req.body);
    if (expectedStaffId !== staff.id) throw new ErpStoreError(409,"직원 연결이 바뀌었습니다. 새 제안을 받아 주세요.");
    await store.billing.create(staff.id,input,{user,fingerprint});
    res.json({success:true});
  }));
  router.post("/bot/bills/create-and-request",handle(async(req,res)=>{
    if (req.body?.deposit !== undefined) bankTeam(req);
    const staff=await linked(req.body?.slackUserId);
    const {slackUserId:user,expectedStaffId,fingerprint,duplicateIds,deposit,...input}=draftPreviewInput.extend({
      slackUserId,expectedStaffId:uuid,fingerprint:z.string().regex(/^[0-9a-f]{64}$/),duplicateIds:z.array(uuid),deposit:depositSource.optional(),
    }).parse(req.body);
    if (expectedStaffId !== staff.id) throw new ErpStoreError(409,"직원 연결이 바뀌었습니다. 새 제안을 받아 주세요.");
    await store.billing.createAndRequest(staff.id,input,{user,fingerprint},duplicateIds,deposit);
    res.json({success:true});
  }));
  router.get("/bot/bills/:id/approval-preview",handle(async(req,res)=>{
    const staff = await readStaff(req);
    const {snapshot,duplicates} = await store.billing.preview(uuid.parse(req.params.id),staff.id);
    res.json({staffId:staff.id,version:snapshot.version, summary:snapshotSummary(snapshot),duplicates});
  }));
  router.post("/bot/bills/:id/request-approval",handle(async(req,res)=>{
    const staff = await linked(req.body?.slackUserId);
    const {slackUserId:user,expectedStaffId,...input} = requestInput.omit({assignedTo:true}).extend({slackUserId,expectedStaffId:uuid}).parse(req.body);
    if (expectedStaffId !== staff.id) throw new ErpStoreError(409,"직원 연결이 바뀌었습니다. 새 제안을 받아 주세요.");
    await store.billing.request(uuid.parse(req.params.id),staff.id,input,user);
    res.json({success:true});
  }));
  // 서비스 간 송달 경로. 승인 권한과 결재 상태를 변경할 수 없다.
  router.get("/bot/approval-notices",handle(async(req,res)=>{
    res.json(await store.billing.delivery.queue(uuid.optional().parse(req.query.after)));
  }));
  router.get("/bot/approval-notices/:id",handle(async(req,res)=>{
    res.json(await store.billing.delivery.read(uuid.parse(req.params.id)));
  }));
  router.post("/bot/approval-notices/:id",handle(async(req,res)=>{
    res.json(await store.billing.delivery.record(uuid.parse(req.params.id),deliveryInput.parse(req.body)));
  }));
  router.post("/bot/approvals/:id/interaction",handle(async(req,res)=>{
    const staff = await linked(req.body?.slackUserId,true);
    res.json(await store.billing.slackInteraction(uuid.parse(req.params.id),staff.id,interactionInput.parse(req.body)));
  }));
  for (const decision of ["approve","reject"] as const) {
    router.post("/bot/approvals/:id/"+decision,handle(async(req,res)=>{
      const staff = await linked(req.body?.slackUserId,true);
      const {reason,reconfirmed,...click} = interactionInput.merge(decisionInput).strict().parse(req.body);
      res.json(await store.billing.decide(uuid.parse(req.params.id),staff.id,decision,{expectedVersion:click.expectedVersion,reason,reconfirmed},click));
    }));
  }
  async function requireStaffRead(req: Request) {
    if (req.get("X-ERP-Read-Version") !== "staff-v1") throw new ErpStoreError(403, "직원 연결이 필요한 봇 조회입니다.");
    await readStaff(req);
  }
  router.get("/bot/clients", handle(async (req, res) => {
    await requireStaffRead(req);
    const { q } = z.object({ q: z.string().trim().min(2).max(100) }).strict().parse(req.query);
    res.json(await reads.customers(q));
  }));
  router.get("/bot/channels", handle(async (req, res) => {
    await requireStaffRead(req);
    res.json(await reads.channels());
  }));
  router.get("/bot/clients/summary", handle(async (req, res) => {
    await requireStaffRead(req);
    res.json(await store.botClientSummary());
  }));
  router.get("/bot/staff/by-slack/:slackUserId", handle(async (req, res) => {
    const user = slackUserId.safeParse(req.params.slackUserId);
    const staff = user.success && await store.linkedStaff(user.data);
    if (!staff) throw new ErpStoreError(404, "연결된 ERP 직원을 찾을 수 없습니다.");
    res.json({ name: staff.name, role: staff.role, ...(req.query.identity==="1" && {id:staff.id}) });
  }));
  router.use("/bot", recordWrites(store, true));
  const missing: RequestHandler = (_req, res) => { res.status(404).json({ message: "ERP 경로를 찾을 수 없습니다." }); };
  router.use("/bot", missing);
  router.post("/login", handle(async (req, res) => {
    const { login, password } = loginInput.parse(req.body);
    const ip = loginIp(req.ip);
    const staff = await store.authenticate(login, password, ip);
    if (!staff) throw new ErpStoreError(401, "로그인 정보를 확인해 주세요. 5회 실패 시 15분간 잠깁니다.");
    const isAdmin = req.session.isAdmin;
    const pending = Object.entries(req.session.mcpConsents ?? {}).filter(([,e])=>
      e.until>Date.now() && (!e.staffId || e.staffId===staff.id));
    await rotateSession(req);
    if(pending.length) req.session.mcpConsents=Object.fromEntries(pending);
    if (isAdmin) req.session.isAdmin = true;
    req.session.erpStaffId = staff.id;
    req.session.erpAt = Date.now();
    await saveSession(req);
    res.json(staff);
  }));
  router.get("/drive/callback",
    (_req, res, next) => { res.set("Referrer-Policy", "no-referrer"); next(); },
    requireErp(store, (_req, res) => res.redirect(303, "/erp/settings/drive?result=failed")),
    driveCallback(store.drive),
  );
  router.use(requireErp(store));
  router.use("/drive",driveRoutes(store.drive));
  router.use(serviceRequestRoutes(store),extraRoutes(store),reportRoutes(store),visitRuleRoutes(store),visitRoutes(store),crmWebRoutes(store),quoteWebRoutes(store),subscriptionRoutes(store));
  router.use("/payple", requireOwner, paypleWebRoutes(store));
  router.use("/costs", requireOwner, costRoutes(store));
  router.post("/logout", handle(async (req, res) => {
    emptyBody.parse(req.body);
    const isAdmin = req.session.isAdmin;
    await rotateSession(req);
    if (isAdmin) { req.session.isAdmin = true; await saveSession(req); }
    res.json({ success: true });
  }));
  router.get("/bank/transactions", handle(async (req, res) => {
    const filters = bankFilters.parse(req.query);
    res.json(await store.bank.transactions(res.locals.erpStaff, filters));
  }));
  router.get("/bank/matching",handle(async(req,res)=>res.json(await store.payments.deposits(res.locals.erpStaff.role,depositQuery.parse(req.query)))));
  router.get("/bank/transactions/:id/candidates",handle(async(req,res)=>{
    const {search}=z.object({search:z.string().trim().max(100).default("")}).strict().parse(req.query);
    res.json(await store.payments.detail(uuid.parse(req.params.id),res.locals.erpStaff.role,search));
  }));
  router.get("/bank/matches/settings",requireOwner,handle(async(_req,res)=>res.json(await store.payments.settings())));
  router.patch("/bank/matches/settings",requireOwner,handle(async(req,res)=>res.json(await store.payments.configure(res.locals.erpStaff.id,settingsInput.parse(req.body)))));
  router.post("/bank/matches/auto",requireOwner,handle(async(req,res)=>{
    emptyBody.parse(req.body);res.json(await store.payments.sweep(res.locals.erpStaff.id));
  }));
  router.post("/bank/matches/confirm",handle(async(req,res)=>res.json(await store.payments.confirm(res.locals.erpStaff.id,allocationInput.parse(req.body)))));
  router.post("/bank/matches/release",handle(async(req,res)=>res.json(await store.payments.release(res.locals.erpStaff.id,releaseInput.parse(req.body)))));
  router.post("/bank/transactions/:id/classify",requireOwner,handle(async(req,res)=>{
    const input=classifyInput.parse(req.body);
    if(uuid.parse(req.params.id)!==input.bankId)throw new ErpStoreError(400,"거래를 다시 선택해 주세요.");
    res.json(await store.payments.classify(res.locals.erpStaff.id,input));
  }));
  router.get("/receivables",handle(async(req,res)=>{
    const {month,clientId}=financeQuery.parse(req.query);res.json(await store.payments.finance(month,clientId));
  }));
  router.get("/receivables/clients/:id",handle(async(req,res)=>{
    const {month}=financeQuery.omit({clientId:true}).parse(req.query);res.json(await store.payments.finance(month,uuid.parse(req.params.id)));
  }));
  router.get("/finance/today",handle(async(_req,res)=>{
    const {bills,clients,...summary}=await store.payments.finance();res.json(summary);
  }));
  router.get("/bills/:id/payments",handle(async(req,res)=>res.json(await store.payments.bill(uuid.parse(req.params.id)))));
  router.post("/bills/:id/check-payment-history",requireOwner,handle(async(req,res)=>res.json(await store.payments.checkHistory(res.locals.erpStaff.id,uuid.parse(req.params.id),historyInput.parse(req.body)))));
  router.get("/bank/imports", handle(async (req, res) => {
    const { page } = bankPage.parse(req.query);
    res.json(await store.bank.history(res.locals.erpStaff, page));
  }));
  router.get("/bank/transactions/:id", handle(async (req, res) => {
    const result = await store.bank.transactions(res.locals.erpStaff, { page: 1 }, uuid.parse(req.params.id));
    if (!result.items.length) throw new ErpStoreError(404, "거래를 찾을 수 없습니다.");
    res.json(result.items[0]);
  }));
  router.get("/bank/imports/:id", handle(async (req, res) => {
    const result = await store.bank.history(res.locals.erpStaff, 1, uuid.parse(req.params.id));
    if (!result.items.length) throw new ErpStoreError(404, "가져오기 기록을 찾을 수 없습니다.");
    res.json(result.items[0]);
  }));
  router.post("/bank/imports/preview", handle(async (req, res) =>
    res.json(await store.bank.imports.preview(res.locals.erpStaff, req.body, req.sessionID))));
  router.post("/bank/imports/confirm", handle(async (req, res) => {
    const { token, ...input } = bankConfirmation.parse(req.body);
    res.json(await store.bank.imports.confirm(res.locals.erpStaff, input, req.sessionID, token));
  }));
  router.get(
    "/bank/reviews",
    handle(async (req, res) => res.json(await store.bank.reviews(res.locals.erpStaff, bankPage.parse(req.query).page)))
  );
  router.post(
    "/bank/reviews",
    handle(async (req, res) => {
      const { token, ...input } = bankConfirmation.parse(req.body);
      res.json(await store.bank.imports.submitReview(res.locals.erpStaff, input, req.sessionID, token));
    })
  );
  router.post(
    "/bank/reviews/:id/preview",
    requireOwner,
    handle(async (req, res) =>
      res.json(
        await store.bank.imports.reviewPreview(res.locals.erpStaff, uuid.parse(req.params.id), req.body, req.sessionID)
      )
    )
  );
  router.post(
    "/bank/reviews/:id/approve",
    requireOwner,
    handle(async (req, res) => {
      const { token, ...choices } = bankReviewChoices.extend({ token: z.string().min(1).max(200) }).parse(req.body);
      res.json(
        await store.bank.imports.approveReview(
          res.locals.erpStaff,
          uuid.parse(req.params.id),
          choices,
          req.sessionID,
          token
        )
      );
    })
  );
  router.post(
    "/bank/reviews/:id/reject",
    requireOwner,
    handle(async (req, res) => {
      emptyBody.parse(req.body);
      res.json(await store.bank.imports.rejectReview(res.locals.erpStaff, uuid.parse(req.params.id)));
    })
  );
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

  router.post("/bills", handle(async (req,res) => {
    const input = createBillInput.parse(req.body);
    res.status(201).json(await store.billing.create(res.locals.erpStaff.id,input));
  }));
  router.patch("/bills/:id", handle(async (req,res) =>
    res.json(await store.billing.patch(uuid.parse(req.params.id),res.locals.erpStaff.id,patchBillInput.parse(req.body)))));
  router.get("/bills/:id/approval-preview", handle(async (req,res) => res.json(await store.billing.preview(uuid.parse(req.params.id),res.locals.erpStaff.id))));
  router.get("/bills/:id/issue-deadline", handle(async (req,res) => res.json(await store.billing.due(uuid.parse(req.params.id)))));
  router.get("/bills/:id/issue-status", handle(async (req,res) => {
    const {status,issuedAt,lastCheckedAt,issueError,hasIssuanceKey,ntsTransactionId}=await store.billDetail(uuid.parse(req.params.id));
    res.json({status,issuedAt,lastCheckedAt,issueError,hasIssuanceKey,hasApprovalNumber:!!ntsTransactionId});
  }));
  router.post("/bills/:id/request-approval", handle(async (req,res) =>
    res.json(await store.billing.request(uuid.parse(req.params.id),res.locals.erpStaff.id,requestInput.parse(req.body)))));
  for (const action of ["withdraw","reopen","cancel"] as const) {
    router.post("/bills/:id/"+action,handle(async (req,res) =>
      res.json(await store.billing.transition(uuid.parse(req.params.id),res.locals.erpStaff.id,action,actionInput.parse(req.body)))));
  }
  for (const action of ["retry-now","reconcile"]) {
    router.post("/bills/:id/"+action,requireOwner,handle(async (req,res) =>
      res.json(await store.billing.retry(uuid.parse(req.params.id),res.locals.erpStaff.id,action==="reconcile",actionInput.parse(req.body)))));
  }
  router.post("/bills/:id/resolve-review",requireOwner,handle(async(req,res) =>
    res.json(await store.billing.resolve(uuid.parse(req.params.id),res.locals.erpStaff.id,reviewInput.parse(req.body)))));
  router.use("/approvals",requireOwner);
  router.get("/approvals",handle(async(_req,res)=>res.json(await store.billing.approvals(res.locals.erpStaff.id))));
  router.get("/approvals/:id",handle(async(req,res)=>res.json(await store.billing.approval(uuid.parse(req.params.id),res.locals.erpStaff.id))));
  for (const decision of ["approve","reject"] as const) {
    router.post("/approvals/:id/"+decision,handle(async(req,res)=>
      res.json(await store.billing.decide(uuid.parse(req.params.id),res.locals.erpStaff.id,decision,decisionInput.parse(req.body)))));
  }
  router.get("/bills", handle(async (req, res) => res.json(await store.listBills(billsQuery.parse(req.query)))));
  router.get("/bills/:id", handle(async (req, res) => res.json(await store.billDetail(uuid.parse(req.params.id)))));
  router.get("/clients", handle(async (req, res) => res.json(await store.listClients(clientsQuery.parse(req.query)))));
  router.get("/channels", handle(async (req, res) => res.json(await store.listChannels(channelsQuery.parse(req.query)))));
  router.get("/clients/:id", handle(async (req, res) => res.json(await store.clientDetail(uuid.parse(req.params.id)))));
  router.get("/sites/:id", handle(async (req, res) => res.json(await store.getRecord("site", uuid.parse(req.params.id)))));
  router.get("/channels/:id", handle(async (req, res) => res.json(await store.getRecord("channel", uuid.parse(req.params.id)))));
  router.use(recordWrites(store, false));
  router.get("/activity", handle(async (req, res) => {
    const { entity, id } = activityQuery.parse(req.query);
    assertActivityAccess(entity, res.locals.erpStaff.role);
    res.json(await store.activity(entity, id));
  }));
  router.use(missing);
  router.use(workspaceError);
  return router;
}

// Both transports register the same record handlers. Only the web also mounts
// channel creation, channel archival, restoration and staff notes.
function recordWrites(store: ErpStore, bot: boolean) {
  const router = Router();
  const memo = storedNote.optional();
  const clientUpdate = bot ? clientPatch.extend({ memo }) : clientPatch;
  const channelUpdate = bot ? channelPatch.extend({ memo }) : channelPatch;
  type Write = (body: unknown, id: string, actor: WriteActor, role: string) => Promise<unknown>;
  function write(fn: Write) {
    return handle(async (req, res) => {
      let body = req.body;
      let staff = res.locals.erpStaff;
      let actor: WriteActor;
      if (bot) {
        const link = slackUserId.safeParse(body?.slackUserId);
        const linked = link.success && await store.linkedStaff(link.data);
        if (!linked) throw new ErpStoreError(403, "사용 가능한 ERP 직원 연결이 필요합니다.");
        staff = linked;
        actor = { staffId: staff.id, slackUserId: link.data };
        const { slackUserId: _user, ...fields } = body;
        if (req.method === "PATCH" && Object.hasOwn(fields, "expected")) {
          actor.expected = z.record(z.unknown()).parse(fields.expected);
          delete fields.expected;
        }
        body = fields;
      } else {
        actor = staff.id;
      }
      const result = await fn(body, req.params.id && uuid.parse(req.params.id), actor, staff.role);
      res.json(bot ? { success: true } : result);
    });
  }
  router.post("/clients", write((body, _id, actor) => store.createRecord({ entity: "client", data: clientInput.parse(body) }, actor)));
  router.post("/sites", write((body, _id, actor) => store.createRecord({ entity: "site", data: siteInput.parse(body) }, actor)));
  if (!bot) router.post("/channels", write((body, _id, actor) => store.createRecord({ entity: "channel", data: channelInput.parse(body) }, actor)));
  router.patch("/clients/:id", write((body, id, actor) => store.updateRecord(id, { entity: "client", data: nonempty(clientUpdate.parse(body)) }, actor)));
  router.patch("/sites/:id", write((body, id, actor) => store.updateRecord(id, { entity: "site", data: nonempty(sitePatch.parse(body)) }, actor)));
  router.patch("/channels/:id", write((body, id, actor) => store.updateRecord(id, { entity: "channel", data: nonempty(channelUpdate.parse(body)) }, actor)));
  for (const entity of ["client", "site", "channel"] satisfies BusinessEntity[]) {
    if (bot && entity === "channel") continue;
    for (const action of bot ? ["archive"] : ["archive", "restore"]) {
      router.post(`/${entity}s/:id/${action}`, write((body, id, actor) => {
        emptyBody.parse(body);
        return store.archiveRecord(entity, id, action === "archive", actor);
      }));
    }
  }
  router.post("/activity/note", write(async (body, _id, actor, role) => {
    const { entity, id, note } = noteInput.parse(body);
    if (bot && (entity === "staff" || entity === "bill" || entity === "opportunity" || entity === "task" || entity === "quote")) throw new ErpStoreError(403, "봇은 거래처·현장·채널에만 메모할 수 있습니다.");
    assertActivityAccess(entity, role);
    await store.note(entity, id, note, actor);
    return { success: true };
  }));
  return router;
}
