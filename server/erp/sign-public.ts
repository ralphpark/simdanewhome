import express, {
  type ErrorRequestHandler,
  type Request,
  type RequestHandler,
  type Response,
  Router,
} from "express";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import { cleanErpText } from "../../shared/erp-validation";
import { declineReasons, typedNameMismatch } from "../../shared/erp-sign";
import { clientAddress, tooMany } from "./mcp/transport";
import { ErpStoreError } from "./error";
import type { SigningService } from "./sign-service";
import { sha256 } from "./quote-pdf";

const requestContext=Symbol.for("@vercel/request-context");
type FunctionRuntime = { [requestContext]?: { get(): {waitUntil?(work:Promise<void>):void} | undefined } };
const base = "/api/erp/sign", cookie = "__Host-simda-sign-";
const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; form-action 'self'; base-uri 'none'; object-src 'none'",
};
const shell =
  '<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1"><title>심다 전자서명</title><link rel="stylesheet" href="/sign-assets/sign.css"><script defer src="/sign-assets/sign.js"></script></head><body><main><header>심다 · 전자서명</header><h1>계약 내용 확인</h1><p id="notice" role="status" aria-live="polite"></p><section id="content"><button id="open" disabled>내용 보기</button></section></main></body></html>';
export function signPublic(
  s: SigningService,
  secret: string,
  limit: (k: "sign_view" | "sign_submit", key: string) => Promise<boolean>,
  origin = "https://simda.kr",
  enqueueCopy?: (requestId:string) => Promise<void>,
) {
  const router = Router(),
    mac = (value: string) => createHmac("sha256", secret).update("sign-v1/" + value).digest("base64url");
  const fail = () => new ErpStoreError(410, "서명 페이지를 다시 열어 주세요.");
  type Session = { id: string; viewId: string; csrf: string; until: number; done?: boolean };
  function session(req: Request): Session {
    const parsed = z.string().uuid().safeParse(req.query.v);
    if (!parsed.success) throw fail();
    const prefix = cookie + parsed.data + "=";
    const value =
      (req.headers.cookie ?? "").split(/;\s*/).find((k) => k.startsWith(prefix))?.slice(prefix.length) ?? "";
    const [payload, sig, ...rest] = value.split(".");
    if (!payload || !sig || rest.length || payload.length > 800) throw fail();
    const a = Buffer.from(mac(payload)), b = Buffer.from(sig);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw fail();
    const v = JSON.parse(Buffer.from(payload, "base64url").toString()) as Session;
    if (v.viewId !== parsed.data || req.get("X-Sign-CSRF") !== v.csrf || v.until <= Date.now()) throw fail();
    return v;
  }
  function attach(res: Response, v: Session) {
    const p = Buffer.from(JSON.stringify(v)).toString("base64url");
    res.cookie(cookie + v.viewId, p + "." + mac(p), {
      httpOnly: true,
      secure: true,
      sameSite: "strict",
      path: "/",
      maxAge: v.until - Date.now(),
    });
  }
  const handle = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => (req, res, next) => {
    void fn(req, res).catch(next);
  };
  const connection = (req: Request) => {
    const ip = clientAddress(req);
    return {
      ip: isIP(ip) ? ip : null,
      device: cleanErpText((req.get("user-agent") ?? "").slice(0, 2048)).slice(0, 2048) || null,
    };
  };
  router.use(["/sign", base], (_req, res, next) => {
    res.on("finish", () => {
      if (res.statusCode >= 400) {
        console.warn("[공개 서명]", { name: res.locals.signErrorName ?? "HttpError", status: res.statusCode });
      }
    });
    res.set(headers);
    next();
  });
  router.get("/sign", (_req, res) => res.type("html").send(shell));
  router.use(
    /^\/sign(?!-assets(?:\/|$))/i,
    (_req, res) => res.set(headers).status(404).type("text").send("서명 링크를 확인해 주세요."),
  );
  router.use(base, (req, res, next) => {
    if (req.method === "POST" && req.get("origin") !== origin) {
      return res.status(403).json({ message: "서명 페이지에서 다시 시도해 주세요." });
    }
    if (req.method === "POST" && !req.is("application/json")) {
      return res.status(415).json({ message: "JSON 요청을 사용해 주세요." });
    }
    next();
  });
  router.use(base, (req, res, next) => {
    const kind = ["/submit", "/decline"].includes(req.path) ? "sign_submit" : "sign_view";
    void limit(kind, "ip/" + clientAddress(req)).then((ok) => {
      if (ok) next();
      else tooMany(res);
    }).catch(next);
  });
  router.use(base, express.json({ limit: "185kb", inflate: false }));
  router.post(
    base + "/view",
    handle(async (req, res) => {
      const { token } = z.object({ token: z.string().regex(/^[\w-]{43}$/) }).strict().parse(req.body);
      if (!await limit("sign_view", "token/" + sha256(token))) return tooMany(res);
      const v = await s.view(token, connection(req)), csrf = randomBytes(24).toString("base64url");
      attach(res, {
        id: v.id,
        viewId: v.viewId,
        csrf,
        until: Math.min(Date.now() + 30 * 60000, Date.parse(v.expiresAt)),
      });
      res.json({ ...v.details, csrf, viewId: v.viewId });
    }),
  );
  router.use(base, (req, res, next) => {
    try {
      const v = session(req);
      if (req.method === "POST" && v.done && !["/submit", "/delivery"].includes(req.path)) {
        throw fail();
      }
      res.locals.sign = v;
      next();
    } catch (error) {
      next(error);
    }
  });
  for (const kind of ["original", "completed"] as const) {
    router.get(
      base + "/" + kind,
      handle(async (req, res) => {
        const v = res.locals.sign, signed = kind === "completed";
        if (!!v.done !== signed) throw fail();
        const bytes = await s.file(v.id, v.viewId, signed);
        res.set("Content-Security-Policy", "frame-ancestors 'none'").type("application/pdf")
          .set(
            "Content-Disposition",
            (req.query.download === "1" ? "attachment" : "inline") + '; filename="' +
              (signed ? "signed" : "quote") + '.pdf"',
          ).send(bytes);
      }),
    );
  }
  router.post(
    base + "/delivery",
    handle(async (_req, res) => {
      const v = res.locals.sign;
      if (!v.done) throw fail();
      // 서명 원본에서 크론이 누락을 대조하므로 사본 예약 실패도 고객 송달을 막지 않는다.
      try {
        await enqueueCopy?.(v.id);
      } catch {
        console.warn("[서명] 드라이브 사본 예약 보류");
      }
      const mail = Promise.resolve().then(() => s.dispatchCompleted(v.id))
        .catch(() => console.warn("[서명] 완료 메일 송달 보류"));
      // Vercel can suspend the invocation immediately after 204; retain the existing SMTP attempt.
      (globalThis as FunctionRuntime)[requestContext]?.get()?.waitUntil?.(mail);
      res.sendStatus(204);
    }),
  );
  router.post(
    base + "/submit",
    handle(async (req, res) => {
      const v = res.locals.sign;
      if (!await limit("sign_submit", "request/" + v.id)) return tooMany(res);
      const result = await s.submit(v.id, v.viewId, req.body, connection(req));
      if (!v.done) attach(res, { ...v, done: true, until: Date.now() + 10 * 60000 });
      res.json(result);
    }),
  );
  router.post(
    base + "/decline",
    handle(async (req, res) => {
      const v = res.locals.sign;
      if (!await limit("sign_submit", "request/" + v.id)) return tooMany(res);
      const { reason } = z.object({ reason: z.enum(declineReasons), confirmed: z.literal(true) }).strict().parse(
        req.body,
      );
      await s.decline(v.id, reason, connection(req));
      res.clearCookie(cookie + v.viewId, { path: "/", secure: true, httpOnly: true, sameSite: "strict" }).json({
        closed: true,
      });
    }),
  );
  router.use(base, (_req, res) => res.status(404).json({ message: "서명 경로를 확인해 주세요." }));
  const errors: ErrorRequestHandler = (err, _req, res, _next) => {
    const status = err instanceof ErpStoreError
      ? err.status
      : err?.type === "entity.too.large"
      ? 413
      : err instanceof z.ZodError || err?.status === 400
      ? 400
      : 503;
    const mismatch = err instanceof z.ZodError &&
      err.issues.some((issue) => issue.code === "custom" && issue.message === typedNameMismatch);
    const name = err instanceof ErpStoreError
      ? "ErpStoreError"
      : err instanceof z.ZodError
      ? "ZodError"
      : err instanceof SyntaxError
      ? "SyntaxError"
      : err instanceof RangeError
      ? "RangeError"
      : "Error";
    res.locals.signErrorName = name;
    const message = mismatch
      ? typedNameMismatch
      : status === 410
      ? "사용할 수 없는 서명 링크입니다. 담당자에게 새 링크를 요청해 주세요."
      : status === 413
      ? "서명 자료가 너무 큽니다."
      : status === 400
      ? "서명 입력을 확인해 주세요."
      : "서명 요청을 처리할 수 없습니다.";
    res.status(status).json({ message });
  };
  router.use(base, errors);
  return router;
}
