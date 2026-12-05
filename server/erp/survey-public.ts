import express, { type ErrorRequestHandler, Router } from "express";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { clientAddress, tooMany } from "./mcp/transport";
import { ErpStoreError } from "./error";
import { sha256 } from "./quote-pdf";
import { type Surveys, surveyUnavailable } from "./surveys";
import { surveyAnswer } from "../../shared/erp-requests";

const base = "/api/erp/survey",
  cookie = "__Host-simda-survey-",
  headers = {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy":
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
  };
const reopen = new ErpStoreError(410, "메일의 설문 링크를 다시 열어 주세요.");
const shell =
  '<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>심다 방문 만족도</title><link rel="stylesheet" href="/survey-assets/survey.css"><script defer src="/survey-assets/survey.js"></script></head><body><main><h1>방문 만족도 설문</h1><p>응답은 서비스 개선에 쓰이며 1년 보관합니다.</p><button type="button" id="open" disabled>설문 열기</button><form hidden><fieldset><legend>방문 만족도 (필수)</legend></fieldset><label>한 줄 의견 (선택)<input maxlength="200" name="comment" aria-describedby="comment-help"></label><p id="comment-help">이름·전화번호는 적지 말아 주세요.</p><button>응답 제출</button></form><p role="status" aria-live="polite" id="notice"></p></main></body></html>';
export function surveyPublic(
  s: Pick<Surveys, "mac" | "open" | "submit">,
  limit: (kind: "survey_open" | "survey_submit", key: string) => Promise<boolean>,
  origin = "https://simda.kr",
) {
  const router = Router();
  router.get("/survey", (_req, res) => res.set(headers).type("html").send(shell));
  router.use(/^\/survey(?!-assets(?:\/|$))/i, (_req, res) => res.set(headers).sendStatus(404));
  router.use(base, (req, res, next) => {
    res.set(headers);
    res.on("finish", () => {
      if (res.statusCode < 400) return;
      const category = res.locals.sessionExpired ? "session" : ({
        400: "input", 403: "origin", 404: "route", 410: "link", 413: "size", 415: "format", 429: "limit",
      } as Record<number, string>)[res.statusCode] ?? "server";
      console.warn("[공개 설문]", { status: res.statusCode, category });
    });
    if (req.method !== "POST" || !["/open", "/submit"].includes(req.path)) return res.sendStatus(404);
    if (req.get("origin") !== origin) {
      return res.status(403).json({ message: "설문 페이지에서 다시 시도해 주세요." });
    }
    if (!req.is("application/json")) return res.sendStatus(415);
    void limit(req.path === "/open" ? "survey_open" : "survey_submit", "ip/" + clientAddress(req)).then((ok) =>
      ok ? next() : tooMany(res)
    ).catch(next);
  }, express.json({ limit: "3kb", inflate: false }));
  router.post(base + "/open", async (req, res, next) => {
    try {
      const parsed = z.object({ token: z.string().regex(/^[\w-]{43}$/) }).strict().safeParse(req.body);
      if (!parsed.success) throw surveyUnavailable();
      const hash = sha256(parsed.data.token);
      if (!await limit("survey_open", "token/" + hash)) return tooMany(res);
      const { until, done } = await s.open(hash);
      if (done) return res.json({ done: true });
      const csrf = randomBytes(24).toString("base64url"), expires = Math.min(Date.now() + 1800000, until);
      const payload = [hash, expires, csrf].join(".");
      res.cookie(cookie + csrf, payload + "." + s.mac("session", payload), {
        httpOnly: true,
        secure: true,
        sameSite: "strict",
        path: "/",
        maxAge: expires - Date.now(),
      });
      res.json({ csrf });
    } catch (e) {
      next(e);
    }
  });
  router.post(base + "/submit", async (req, res, next) => {
    try {
      const csrf = req.get("X-Survey-CSRF") ?? "";
      if (!/^[\w-]{32}$/.test(csrf)) throw reopen;
      const prefix = cookie + csrf + "=",
        value = (req.headers.cookie ?? "").split(/;\s*/).find((x) => x.startsWith(prefix))?.slice(
          prefix.length,
        );
      const [hash, until, nonce, signature, ...extra] = (value ?? "").split(".");
      if (
        extra.length || !/^[a-f0-9]{64}$/.test(hash) || !/^\d{13}$/.test(until) ||
        Number(until) <= Date.now() || nonce !== csrf || !/^[a-f0-9]{64}$/.test(signature ?? "")
      ) throw reopen;
      if (
        !timingSafeEqual(Buffer.from(signature), Buffer.from(s.mac("session", [hash, until, nonce].join("."))))
      ) throw reopen;
      if (!await limit("survey_submit", "token/" + hash)) return tooMany(res);
      await s.submit(hash, surveyAnswer.parse(req.body));
      res.json({ done: true });
    } catch (e) {
      next(e);
    }
  });
  const error: ErrorRequestHandler = (err, _req, res, _next) => {
    const status = err?.status === 410
      ? 410
      : err instanceof z.ZodError || err?.status === 400
      ? 400
      : err?.status === 413
      ? 413
      : 503;
    res.locals.sessionExpired = err === reopen;
    res.set(headers).status(status).json({
      message: err === reopen ? reopen.message : status === 410
        ? surveyUnavailable().message
        : status === 400
        ? "별점과 한 줄 의견을 확인해 주세요."
        : "잠시 후 다시 시도해 주세요.",
    });
  };
  router.use(base, error);
  return router;
}
