import { reviewConfirmation } from "./confirm";
import { ErpStoreError } from "../error";
import { type ErrorRequestHandler, type Request, type RequestHandler, type Response, Router } from "express";
import { z } from "zod";
import { requireErp } from "../auth";
import type { ErpStore } from "../store";
import type { Access } from "./access";
import {
  clientLabel,
  codeClient,
  configuredClientIds,
  invalid,
  issuer,
  OAuthError,
  visitScope,subscriptionScope,quoteScope,crmScope, paypleScope,
  type Pending,
  randomToken,
  requestScope,
  readScope,
  resource,
  scopes,
  supported,
  tokenRequest,
  validateAuthorization,
} from "./oauth";
import { clientAddress, mcpPost, tooMany } from "./transport";

const wrap = (run: (req: Request, res: Response) => Promise<unknown>): RequestHandler => (req, res, next) => {
  run(req, res).catch(next);
};
const save = (req: Request) =>
  new Promise<void>((resolve, reject) => req.session.save((e) => e ? reject(e) : resolve()));
const id = z.string().regex(/^[\w-]{43}$/);
const escape = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
function pending(req: Request, key: unknown, staffId: string) {
  const flow = id.parse(key), entry = req.session.mcpConsents?.[flow];
  if (!entry || entry.until <= Date.now() || entry.staffId && entry.staffId !== staffId) throw invalid();
  return { flow, entry };
}
function consentPage(entry: Pending, flow: string, name: string, owner: boolean) {
  const v = entry.input, host = new URL(v.redirect_uri).host;
  const payple = owner && scopes(v.scope).includes(paypleScope);
  return `<!doctype html><html lang="ko"><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Claude 연결 승인 · 심다 ERP</title><main style="max-width:32rem;margin:2rem auto;padding:1rem;font:1rem/1.6 system-ui;overflow-wrap:anywhere">
<h1>Claude 연결 승인</h1><p>${escape(name)}님의 심다 ERP를 ${clientLabel(v.client_id)}에 연결합니다.</p>
<p>반환 주소 · ${v.client_id === codeClient ? "이 기기의 루프백 " : ""}${escape(host)}</p>
<form method="post" action="/api/oauth/authorize"><input type="hidden" name="flow" value="${flow}"><input type="hidden" name="nonce" value="${entry.nonce}">
<p>거래처·현장·채널·청구·미수·입금과 오늘 요약을 조회할 수 있습니다.</p>
${scopes(v.scope).includes(requestScope) ? '<label><input type="checkbox" name="request" value="yes"> 메모·청구 초안·승인 요청 미리보기 (ERP에서 확정해야 저장)</label><br>' : ""}
${scopes(v.scope).includes(subscriptionScope) ? '<label><input type="checkbox" name="subscriptions" value="yes"> 정기관리 구독 조회</label><br>' : ""}
${scopes(v.scope).includes(visitScope) ? '<label><input type="checkbox" name="visits" value="yes"> 현장 일정 조회 (작성 동의 시 내 방문 등록)</label><br>' : ""}
${scopes(v.scope).includes(quoteScope) ? '<label><input type="checkbox" name="quotes" value="yes"> 견적 조회 (작성 동의 시 초안 미리보기)</label><br>' : ""}
${scopes(v.scope).includes(crmScope) ? '<label><input type="checkbox" name="crm" value="yes"> 영업 기회·할 일 조회 (작성 동의를 함께 선택하면 기회·할 일 작성 미리보기)</label><br>' : ""}
${payple ? '<label><input type="checkbox" name="payple" value="yes"> 페이플 예치금 조회도 허용</label>' : ""}
<p>연결은 최대 90일 동안 유지됩니다. ERP 설정의 ‘Claude 연결’에서 언제든 끊을 수 있습니다.</p>
<p><strong>방금 본인 Claude에서 연결을 누른 경우에만 허용하세요. 다른 사람이 보낸 링크라면 거절하세요.</strong></p>
<button name="decision" value="allow">허용</button> <button name="decision" value="deny">거절</button>
<button name="decision" value="switch">다른 직원으로 로그인</button><p>직원을 바꾸면 Claude에서 새 연결을 시작해 주세요.</p></form></main></html>`;
}
export const mcpError: ErrorRequestHandler = (err, _req, res, _next) => {
  const known = err instanceof OAuthError;
  const status = known
    ? err.status
    : err.type === "entity.too.large"
    ? 413
    : err instanceof z.ZodError || err instanceof SyntaxError
    ? 400
    : 500;
  if (status === 429) res.set("Retry-After", "60");
  res.set("Cache-Control", "no-store").status(status).json({
    error: known ? err.code : status < 500 ? "invalid_request" : "server_error",
    message: status < 500
      ? "연결 정보와 권한을 확인해 주세요."
      : "연결을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.",
  });
};
export function mcpRoutes(
  access: Access,
  store: ErpStore,
  secret: string,
  fetcher: typeof fetch = fetch,
  allowedClients = configuredClientIds(),
) {
  const r = Router(), requireStaff = requireErp(store);
  r.get(
    ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/api/mcp"],
    (_req, res) => {
      res.json({
        resource,
        authorization_servers: [issuer],
        bearer_methods_supported: ["header"],
        scopes_supported: supported,
      });
    },
  );
  r.get("/.well-known/oauth-authorization-server", (_req, res) => {
    res.json({
      issuer,
      authorization_endpoint: issuer + "/api/oauth/authorize",
      token_endpoint: issuer + "/api/oauth/token",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: supported,
      client_id_metadata_document_supported: true,
      token_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
    });
  });
  r.use(["/api/oauth", "/api/mcp", "/api/erp/me/claude-connections", "/api/erp/claude-confirm"], (_req, res, next) => {
    res.set({
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    });
    next();
  });
  r.use("/api/oauth", (req, res, next) => {
    if (
      req.method === "POST" && req.path.toLowerCase().replace(/\/$/, "") === "/token" &&
      req.is("application/x-www-form-urlencoded") && req.body?.grant_type === "refresh_token" &&
      tokenRequest.safeParse(req.body).success
    ) return next();
    access.limit("ip", clientAddress(req)).then((ok) => {
      if (ok) next();
      else tooMany(res);
    }).catch(next);
  });
  const authorize = "/api/oauth/authorize";
  r.get(
    authorize,
    (req, res, next) => {
      if (req.query.flow !== undefined) return next();
      wrap(async (req, res) => {
        const input = await validateAuthorization(req.query, fetcher, allowedClients);
        const previous = Object.entries(req.session.mcpConsents ?? {}).filter(([, e]) => e.until > Date.now())
          .slice(-7);
        const flow = randomToken(), nonce = randomToken(), until = Date.now() + 300000;
        await access.beginConsent(nonce);
        req.session.mcpConsents = {
          ...Object.fromEntries(previous),
          [flow]: { input, nonce, until, staffId: req.session.erpStaffId },
        };
        await save(req);
        res.redirect(303, "/erp/oauth/" + flow);
      })(req, res, next);
    },
    requireStaff,
    wrap(async (req, res) => {
      const staff = res.locals.erpStaff, { entry, flow } = pending(req, req.query.flow, staff.id);
      if (scopes(entry.input.scope).includes(visitScope) && !await store.visits.available()) {
        entry.input.scope = scopes(entry.input.scope).filter(s => s !== visitScope).join(" ");
      }
      entry.staffId = staff.id;
      await save(req);
      // Chromium sends Origin: null on a navigation POST from a no-referrer document.
      res.set("Referrer-Policy", "strict-origin").set(
        "Content-Security-Policy",
        `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${
          new URL(entry.input.redirect_uri).origin
        }; frame-ancestors 'none'; base-uri 'none'`,
      )
        .type("html").send(consentPage(entry, flow, staff.name, staff.role === "owner"));
    }),
  );
  r.post(
    authorize,
    requireStaff,
    wrap(async (req, res) => {
      if (req.get("origin") !== issuer || !req.is("application/x-www-form-urlencoded")) {
        throw new OAuthError(403, "access_denied");
      }
      const { flow, entry } = pending(req, req.body?.flow, res.locals.erpStaff.id);
      if (entry.staffId !== res.locals.erpStaff.id || req.body.nonce !== entry.nonce) {
        throw invalid();
      }
      const decision = z.enum(["allow", "deny", "switch"]).parse(req.body.decision);
      if (!await access.consumeConsent(entry.nonce)) throw invalid();
      delete req.session.mcpConsents![flow];
      const v = entry.input;
      if (decision === "switch") {
        const admin = req.session.isAdmin;
        await new Promise<void>((resolve, reject) => req.session.regenerate((e) => e ? reject(e) : resolve()));
        if (admin) req.session.isAdmin = true;
        await save(req);
        res.redirect(303, "/erp/login");
        return;
      }
      await save(req);
      const callback = new URL(v.redirect_uri);
      callback.searchParams.set("state", v.state);
      callback.searchParams.set("iss", issuer);
      if (decision === "deny") callback.searchParams.set("error", "access_denied");
      else {
        callback.searchParams.set(
          "code",
          await access.issue(v, res.locals.erpStaff.id, [
            readScope,
            ...(req.body.payple === "yes" && res.locals.erpStaff.role === "owner" &&
                scopes(v.scope).includes(paypleScope)
              ? [paypleScope]
              : []),
            ...(req.body.request === "yes" && scopes(v.scope).includes(requestScope) ? [requestScope] : []),
            ...(req.body.crm === "yes" && scopes(v.scope).includes(crmScope) ? [crmScope] : []),
            ...(req.body.quotes === "yes" && scopes(v.scope).includes(quoteScope) ? [quoteScope] : []),
            ...(req.body.subscriptions === "yes" && scopes(v.scope).includes(subscriptionScope) ? [subscriptionScope] : []),
            ...(req.body.visits === "yes" && scopes(v.scope).includes(visitScope) && await store.visits.available() ? [visitScope] : []),
          ], entry.nonce),
        );
      }
      res.redirect(303, callback.href);
    }),
  );
  r.post(
    "/api/oauth/token",
    wrap(async (req, res) => {
      if (!req.is("application/x-www-form-urlencoded") || Object.keys(req.query).length) throw invalid();
      res.json(await access.exchange(tokenRequest.parse(req.body)));
    }),
  );
  r.post("/api/mcp", wrap(mcpPost(access, store, secret)));
  r.all("/api/mcp", (_req, res) => {
    res.set("Allow", "POST").status(405).end();
  });
  r.get("/erp/confirm/:id", (_req, res, next) => {
    res.set({ "Content-Security-Policy": "frame-ancestors 'none'", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" });
    next();
  });
  const reviewInput = z.object({ id, ticket: z.string().max(32000).regex(/^[\w-]+$/) }).strict();
  const commitInput = reviewInput.extend({ csrf: id });
  for (const step of ["review", "commit"] as const) {
    r.post("/api/erp/claude-confirm/" + step, requireStaff, wrap(async (req, res) => {
      if (req.get("origin") !== issuer || !req.is("application/json") || req.get("authorization")) {
        throw new OAuthError(403, "access_denied");
      }
      const form = step === "commit" ? commitInput.parse(req.body) : reviewInput.parse(req.body);
      try {
        const result = await reviewConfirmation(
          store, secret, form.id, form.ticket, res.locals.erpStaff.id, req.sessionID,
          "csrf" in form ? String(form.csrf) : undefined,
        );
        res.json(result);
      } catch (err) {
        if (!(err instanceof ErpStoreError)) throw err;
        res.status(err.status).json({ message: err.message });
      }
    }));
  }
  const management = "/api/erp/me/claude-connections";
  r.get(
    management,
    requireStaff,
    wrap(async (_req, res) => {
      const staff = res.locals.erpStaff;
      const rows = await access.list(staff.id);
      res.json({
        items: rows.map(({ clientId, ...r }) => ({ ...r, client: clientLabel(clientId) })),
        activity: await access.activity(staff.id),
      });
    }),
  );
  r.post(
    management + "/:id/revoke",
    requireStaff,
    wrap(async (req, res) => {
      if (req.get("origin") !== issuer || !req.is("application/json")) throw new OAuthError(403, "access_denied");
      await access.revoke(res.locals.erpStaff.id, z.string().uuid().parse(req.params.id));
      res.status(204).end();
    }),
  );
  return r;
}
