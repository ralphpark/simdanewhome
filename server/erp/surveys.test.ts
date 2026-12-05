import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { chrome, chrome360 } from "./test-helpers/chrome-360";
import express from "express";
import {
  erpActivity,
  erpApprovals,
  erpClosedDays,
  erpSites,
  erpStaff,
  erpTasks,
  erpVisits,
  signContracts,
  subscriptionTerms,
  surveyOptOuts,
  visitChecks,
  visitDeliveries,
  visitReports,
  visitSurveys,
} from "../../shared/erp-schema";
import { fixtureDatabase } from "./test-helpers/billing-fixture";
import { assignFieldFollowups } from "./field-followups";
import { Surveys } from "./surveys";
import { surveyPublic } from "./survey-public";
import { McpAccess } from "./mcp/access";
import { apiLogger } from "../api-logging";
import { ReportSending } from "./visit-report-send";
import { sha256 } from "./quote-pdf";
function setup() {
  const f = fixtureDatabase(),
    owner = randomUUID(),
    member = randomUUID(),
    site = randomUUID(),
    contract = randomUUID(),
    sent: (string | undefined)[] = [];
  let clock = new Date(), delivery = "accepted", secret: string | undefined = "fa".repeat(32);
  f.rows(erpStaff).push({ id: owner, role: "owner", active: true, name: "대표" }, {
    id: member,
    role: "member",
    active: true,
    name: "담당",
  });
  f.rows(erpSites).push({ id: site, name: "본관" });
  f.rows(signContracts).push({ id: contract, serviceKind: "monthly" });
  function report(contractId: string | null = contract, eligible = true) {
    const v = randomUUID(), r = randomUUID(), pdf = Buffer.from("승인 PDF");
    f.rows(erpVisits).push({
      id: v,
      siteId: site,
      contractId,
      assignedTo: member,
      state: "done",
      actualOn: "2026-12-04",
      surveyEligible: eligible,
    });
    f.rows(visitChecks).push({ visitId: v, frozen: true });
    f.rows(visitReports).push({
      id: r,
      visitId: v,
      rev: 1,
      content: {},
      pdf,
      hash: sha256(pdf),
      createdBy: member,
    });
    return r;
  }
  const svc = new Surveys(f.db, () => secret, () => clock);
  const mail = new ReportSending(
    f.db,
    async (_rec, _pdf, _id, _rev, link) => {
      sent.push(link);
      return delivery;
    },
    () => ({ enabled: true, company: null, from: "sender@simda.kr" }),
    svc,
  );
  const input = () => ({
    recipient: "care@example.com",
    replyTo: "staff@example.com",
    source: "업무 수신자",
    subject: "방문 보고",
    mode: "smtp" as const,
    key: randomUUID(),
    verified: true as const,
    includeSurvey: true,
  });
  async function decide(id: string, yes = true) {
    const a = await mail.detail(id, owner);
    return mail.decide(id, owner, yes, { proof: a.proof, reconfirmed: true, reason: "대표 확인" });
  }
  return {
    f,
    owner,
    member,
    site,
    svc,
    mail,
    report,
    input,
    decide,
    sent,
    time: (d: Date) => {
      clock = d;
    },
    receipt: (s: string) => {
      delivery = s;
    },
    off: (invalid?: string) => {
      secret = invalid;
    },
  };
}
test("월 두 방문의 동시 승인 요청은 한 자리, 반려는 해제, 접수 불명·재발송은 재초대하지 않는다", async () => {
  const s = setup(), a = s.report(), b = s.report();
  const [first, second] = await Promise.all([
    s.mail.request(a, s.member, s.input()),
    s.mail.request(b, s.member, s.input()),
  ]);
  assert.match(second.surveyReason!, /이미/);
  assert.equal(s.sent.length, 0);
  assert.equal(s.f.rows(visitSurveys)[0].tokenHash, null);
  await s.decide(first.id, false);
  assert.equal(s.f.rows(visitSurveys)[0].state, "released");
  const retry = await s.mail.request(b, s.member, s.input());
  s.receipt("review");
  await s.decide(retry.id);
  await s.decide(retry.id);
  assert.equal(s.sent.length, 1);
  const token = s.sent[0]!.split("#")[1];
  assert.equal(token.length, 43);
  const active = s.f.rows(visitSurveys).find((r) => r.state === "open")!;
  assert.equal(active.tokenHash, sha256(token));
  assert.ok(
    !JSON.stringify([s.f.rows(visitSurveys), s.f.rows(erpApprovals), s.f.rows(erpActivity)]).includes(token),
  );
  const again = await s.mail.request(b, s.member, s.input());
  assert.match(again.surveyReason!, /이미/);
  await s.decide(again.id);
  assert.equal(s.sent[1], undefined);
  const before = await s.svc.dashboard(s.owner);
  assert.equal(before.responses, 0);
  assert.equal(before.average, null);
  assert.equal(before.unconfirmed, 1);
});
test("단건·무계약 방문마다 한 번, 미도입·수동·수신 거부·비밀키 꺼짐은 설문 생략", async () => {
  const s = setup();
  for (const r of [s.report(null), s.report(null)]) {
    const x = await s.mail.request(r, s.member, s.input());
    await s.decide(x.id);
  }
  assert.equal(s.sent.filter(Boolean).length, 2);
  const old = s.report(null, false);
  assert.match((await s.mail.preview(old, s.member, "care@example.com", "smtp")).reason, /도입/);
  const r = s.report(null);
  assert.match((await s.mail.preview(r, s.member, "", "smtp")).reason, /주소/);
  assert.match((await s.mail.preview(r, s.member, "care@example.com", "manual")).reason, /수동/);
  const pending = await s.mail.request(r, s.member, s.input());
  await assert.rejects(
    s.svc.manage(s.member, { action: "record", siteId: s.site, address: "care@example.com" }),
  );
  await s.svc.manage(s.owner, { action: "record", siteId: s.site, address: "CARE@example.com" });
  assert.equal(s.f.rows(visitSurveys).find((x) => x.approvalId === pending.id)?.state, "released");
  const d = await s.decide(pending.id);
  assert.equal(s.sent.length, 2);
  assert.equal(d.delivery, "failed");
  assert.match(d.reason!, /새 발송 결재/);
  assert.match((await s.mail.preview(r, s.member, "care@example.com", "smtp")).reason, /거부/);
  const opt = s.f.rows(surveyOptOuts)[0];
  assert.match(opt.fingerprint, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(opt).includes("example"));
  await assert.rejects(
    s.svc.manage(s.owner, {
      action: "release",
      siteId: s.site,
      address: "other@example.com",
      reason: "고객 요청",
    }),
  );
  await s.svc.manage(s.owner, {
    action: "release",
    siteId: s.site,
    address: "care@example.com",
    reason: "고객 요청",
  });
  assert.equal((await s.mail.preview(r, s.member, "care@example.com", "smtp")).reason, "");
  s.off();
  assert.match((await s.mail.preview(r, s.member, "care@example.com", "smtp")).reason, /꺼져/);
});
test("공개 셸·미리보기는 무기록, 동일 출처 세션·CSRF·공유 제한·중복 응답·저평점 후속 한 건", async (t) => {
  const s = setup(), r = s.report(), a = await s.mail.request(r, s.member, s.input());
  await s.decide(a.id);
  const token = s.sent[0]!.split("#")[1], logs: string[] = [], limits: string[] = [];
  const warnings = t.mock.method(console, "warn", () => {});
  let allow = true;
  const app = express(), srv = app.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(() => {
    srv.closeAllConnections();
    srv.close();
  });
  const origin = "http://127.0.0.1:" + (srv.address() as { port: number }).port;
  app.use(
    apiLogger((x) => logs.push(x)),
    surveyPublic(s.svc, async (k, x) => {
      limits.push(k + "/" + x);
      return allow;
    }, origin),
  );
  const initial = structuredClone(s.f.rows(visitSurveys));
  for (const method of ["GET", "HEAD"]) {
    const response = await fetch(origin + "/survey#" + token, {
      method,
      headers: { "user-agent": "Mail-Security-Scanner" },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.match(response.headers.get("x-robots-tag")!, /noindex/);
  }
  assert.equal(warnings.mock.callCount(), 0);
  assert.equal(limits.length, 0);
  assert.deepEqual(s.f.rows(visitSurveys), initial);
  assert.equal((await fetch(origin + "/survey/qr")).status, 404);
  function post(action: string, data: unknown, cookie = "", csrf = "", from = origin) {
    return fetch(origin + "/api/erp/survey/" + action, {
      method: "POST",
      headers: { origin: from, "Content-Type": "application/json", Cookie: cookie, "X-Survey-CSRF": csrf },
      body: JSON.stringify(data),
    });
  }
  assert.equal((await post("open", { token }, "", "", "https://example.org")).status, 403);
  const open = await post("open", { token });
  assert.equal(open.status, 200);
  const h = open.headers.get("set-cookie")!;
  for (const word of ["HttpOnly", "Secure", "SameSite=Strict"]) assert.ok(h.includes(word));
  const cookie = h.split(";")[0], { csrf } = await open.json();
  assert.deepEqual(s.f.rows(visitSurveys), initial);
  assert.ok(limits.some((x) => x.includes(sha256(token))));
  const answer = { score: 1, comment: "고객 의견 예시" };
  for (const [session, nonce] of [[cookie, "incorrect"], ["", csrf], [cookie.replace(/\.\d{13}\./, ".1000000000000."), csrf]]) {
    const expired = await post("submit", answer, session, nonce);
    assert.equal(expired.status, 410);
    assert.match((await expired.json()).message, /링크를 다시 열어/);
  }
  allow = false;
  assert.equal((await post("submit", answer, cookie, csrf)).status, 429);
  allow = true;
  for (const input of [{ score: 6 }, { score: 0 }, { score: 1, comment: "가".repeat(201) }]) {
    assert.equal((await post("submit", input, cookie, csrf)).status, 400);
  }
  const results = await Promise.all([
    post("submit", answer, cookie, csrf),
    post("submit", answer, cookie, csrf),
  ]);
  for (const r of results) assert.deepEqual(await r.json(), { done: true });
  const expected = s.f.rows(visitSurveys)[0], tasks = s.f.rows(erpTasks);
  assert.equal(expected.score, 1);
  assert.equal(expected.comment, answer.comment);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].eventKey, expected.id);
  assert.equal(tasks[0].assignedTo, s.owner);
  assert.ok(!tasks[0].body.includes(answer.comment));
  assert.deepEqual(logs, []);
  assert.ok(!JSON.stringify(s.f.rows(erpActivity)).includes(answer.comment));
  assert.equal((await s.svc.dashboard(s.owner)).average, 1);
  await assert.rejects(s.svc.dashboard(s.member));
  s.time(new Date(Date.now() + 8 * 86400000));
  const gone = await post("open", { token }),
    unknown = await post("open", { token: randomBytes(32).toString("base64url") });
  assert.equal(gone.status, 410);
  assert.deepEqual(await gone.json(), await unknown.json());
  const diagnostics = warnings.mock.calls.map(call => call.arguments);
  assert.ok(diagnostics.some(([, entry]) => entry.category === "session"));
  for (const [label, entry, ...rest] of diagnostics) {
    assert.equal(label, "[공개 설문]");
    assert.deepEqual(Object.keys(entry).sort(), ["category", "status"]);
    assert.match(entry.category, /^(origin|session|limit|input|link)$/);
    assert.equal(rest.length, 0);
  }
});
test("설문 회수는 기존 열기 세션의 제출까지 막는다", async () => {
  const s = setup(), r = s.report(null), a = await s.mail.request(r, s.member, s.input());
  await s.decide(a.id);
  const row = s.f.rows(visitSurveys)[0];
  await s.svc.open(row.tokenHash);
  await s.svc.manage(s.owner, { action: "revoke", id: row.id });
  await assert.rejects(s.svc.submit(row.tokenHash, { score: 4 }), /사용할 수 없습니다/);
  assert.equal(s.f.rows(erpTasks).length, 0);
});
test("⑤ SQL은 기존 부모·공유 제한을 검증한 뒤 교체하고 공개 역할을 차단한다", () => {
  const sql = readFileSync("docs/erp/PHASE2B-05.sql", "utf8");
  for (
    const [next, old] of [["erp_photo_parent_2b05", "erp_photo_parent_2b03"], [
      "erp_rate_window_survey",
      "erp_mcp_rate_buckets_window_kind_check",
    ], ["erp_activity_mcp_requests", "erp_activity_mcp_visits"]]
  ) {
    assert.ok(
      sql.indexOf("VALIDATE CONSTRAINT " + next) > 0 &&
        sql.indexOf("VALIDATE CONSTRAINT " + next) < sql.indexOf("DROP CONSTRAINT " + old),
    );
  }
  assert.match(sql, /erp_survey_contract REFERENCES public\.erp_contracts\(id\)/);
  assert.match(sql, /field_photo_request ON public\.erp_field_photos\(service_request_id\) WHERE archived_at IS NULL/);
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/);
  assert.match(sql, /EXCEPT ALL/);
  assert.match(sql, /FOREIGN KEY\(visit_id,site_id\)/);
});

test("공개 설문 카운터는 DB를 공유하고 IP·토큰별로 열기 10회 및 제출 3회로 제한한다", async () => {
  const hits = new Map<string, number>(),
    pool = {
      query: async (_sql: string, [hash, _staff, window]: [Buffer, boolean, string]) => {
        const key = hash.toString("hex") + "/" + window, n = (hits.get(key) ?? 0) + 1;
        hits.set(key, n);
        return { rows: [{ window_kind: window, hits: n }] };
      },
    };
  const a = new McpAccess(pool as never, "shared"), b = new McpAccess(pool as never, "shared");
  for (const [kind, n] of [["survey_open", 10], ["survey_submit", 3]] as const) {
    for (const subject of ["ip/db-test", "token/db-test"]) {
      for (let i = 0; i < n; i++) {
        assert.equal(await (i % 2 ? a : b).limit(kind, subject), true);
      }
      assert.equal(await a.limit(kind, subject), false);
    }
  }
});

test("미전송 요청 철회 후 같은 방문의 설문 초대를 다시 예약할 수 있다", async () => {
  const s = setup(), r = s.report(), a = await s.mail.request(r, s.member, s.input());
  await s.mail.withdraw(a.id, s.member);
  await s.mail.withdraw(a.id, s.member);
  assert.equal(s.f.rows(visitSurveys)[0].state, "released");
  assert.equal((await s.mail.request(r, s.member, s.input())).surveyReason, "");
  assert.equal(s.sent.length, 0);
});

test("낮은 점수 후속은 주말과 회사 휴무 다음 영업일, 집계 분모는 실제 응답만", async () => {
  const s = setup();
  s.time(new Date("2026-12-04T06:00:00Z"));
  s.f.rows(erpClosedDays).push({ closedOn: "2026-12-07", name: "회사 휴무" });
  for (const score of [2, 4, null]) {
    const a = await s.mail.request(s.report(null), s.member, s.input());
    await s.decide(a.id);
    if (score !== null) await s.svc.submit(sha256(s.sent.at(-1)!.split("#")[1]), { score });
  }
  const summary = await s.svc.dashboard(s.owner);
  assert.equal(summary.responses, 2);
  assert.equal(summary.average, 3);
  assert.equal(s.f.rows(erpTasks).length, 1);
  assert.equal(s.f.rows(erpTasks)[0].dueOn, "2026-12-08");
});

test("360px 공개 설문에서 링크를 열고 44px 별점을 선택해 세션으로 제출한다", {
  skip: !chrome && "Chromium 미설치",
  timeout: 30000,
}, async (t) => {
  const s = setup(), r = s.report(), a = await s.mail.request(r, s.member, s.input());
  await s.decide(a.id);
  const app = express(), server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  app.use(surveyPublic(s.svc, async () => true, origin));
  app.use("/survey-assets", express.static("public/survey-assets"));
  const { cmd, rendered, evaluate } = await chrome360(t);
  await cmd("Page.navigate", { url: origin + "/survey#" + s.sent[0]!.split("#")[1] });
  await rendered("#open:not(:disabled)");
  assert.equal(await evaluate("document.querySelector('#open').getBoundingClientRect().height>=44"), true);
  await evaluate("document.querySelector('#open').click()");
  await rendered("form:not([hidden])");
  for (const label of ["매우 불만족", "매우 만족", "1년 보관", "이름·전화번호"]) {
    assert.ok((await evaluate("document.body.innerText") as string).includes(label));
  }
  assert.ok(
    await evaluate(
      "document.documentElement.scrollWidth<=360 && !location.hash && document.querySelector('fieldset label').getBoundingClientRect().height>=44",
    ),
  );
  await evaluate(
    "document.querySelector('[value=\"5\"]').click(); document.querySelector('form').requestSubmit()",
  );
  await rendered("form[hidden]");
  assert.equal(s.f.rows(visitSurveys)[0].score, 5);
});

test("구독 조건 행이 없는 정기 계약도 미리보기와 결재 요청이 같은 계약월을 예약한다", async () => {
  const s = setup(), report = s.report();
  assert.equal(s.f.rows(subscriptionTerms).length, 0);
  assert.equal((await s.mail.preview(report, s.member, s.input().recipient, "smtp")).reason, "");
  const a = await s.mail.request(report, s.member, s.input());
  const [invite] = s.f.rows(visitSurveys);
  assert.equal(invite.contractId, s.f.rows(signContracts)[0].id);
  assert.equal(invite.month, "2026-12-01");
  assert.equal(invite.approvalId, a.id);
});

test("발송 직전 비밀키가 없거나 형식이 틀리면 초대만 해제하고 PDF를 한 번 보낸다", async () => {
  for (const key of [undefined, "bad"]) {
    const s = setup(), a = await s.mail.request(s.report(), s.member, s.input());
    s.off(key);
    assert.equal((await s.decide(a.id)).delivery, "accepted");
    await s.decide(a.id);
    assert.deepEqual(s.sent, [undefined]);
    assert.equal(s.f.rows(visitSurveys)[0].state, "released");
    assert.equal(s.f.rows(visitSurveys)[0].tokenHash, null);
  }
});

test("초대 발급 실패·메일 꺼짐·명확한 거절은 실패로 기록하고 계약월 자리를 돌려준다", async t => {
  for (const result of ["issue", "off", "failed"]) {
    const s = setup(), r = s.report(), a = await s.mail.request(r, s.member, s.input());
    if (result === "issue") t.mock.method(s.svc, "issue", async () => { throw Error("발급 지연"); });
    else s.receipt(result);
    assert.equal((await s.decide(a.id)).delivery, "failed");
    assert.equal(s.sent.length, result === "issue" ? 0 : 1);
    const [invite] = s.f.rows(visitSurveys);
    assert.equal(invite.state, "released");
    assert.equal(invite.tokenHash, null);
    assert.equal((await s.mail.request(s.report(), s.member, s.input())).surveyReason, "");
  }
});

test("대표 로그인 잠금 중에도 저평점 할 일을 배정하고 비활성이면 응답 저장 뒤 배정을 재개한다", async () => {
  for (const active of [true, false]) {
    const s = setup(), a = await s.mail.request(s.report(), s.member, s.input());
    await s.decide(a.id);
    const owner = () => s.f.rows(erpStaff).find(r => r.id === s.owner)!;
    Object.assign(owner(), { active, lockedUntil: "2099-01-01T00:00:00Z" });
    const hash = s.f.rows(visitSurveys)[0].tokenHash;
    await s.svc.submit(hash, { score: 2 });
    assert.equal(s.f.rows(visitSurveys)[0].state, "answered");
    assert.equal(s.f.rows(erpTasks).length, active ? 1 : 0);
    owner().active = true;
    await s.f.db.transaction(tx => assignFieldFollowups(tx));
    await s.f.db.transaction(tx => assignFieldFollowups(tx));
    assert.equal(s.f.rows(erpTasks).length, 1);
    assert.equal(s.f.rows(erpTasks)[0].assignedTo, s.owner);
    assert.equal(s.f.rows(visitSurveys)[0].taskId, s.f.rows(erpTasks)[0].id);
  }
});

test("승인 전에 고객이 수신 거부를 해제하면 이미 회수한 초대 없이 PDF만 발송한다", async () => {
  const s = setup(), a = await s.mail.request(s.report(), s.member, s.input());
  const recipient = { siteId: s.site, address: s.input().recipient };
  await s.svc.manage(s.owner, { action: "record", ...recipient });
  await s.svc.manage(s.owner, { action: "release", reason: "고객 요청", ...recipient });
  assert.equal((await s.decide(a.id)).delivery, "accepted");
  assert.deepEqual(s.sent, [undefined]);
  assert.equal(s.f.rows(visitSurveys)[0].state, "released");
});
