import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Express, RequestHandler } from "express";
import { erpBankTransactions, erpBillBankMatches, erpActivity, erpApprovals, erpBillIssueAttempts, erpBills, erpClients, erpStaff } from "../../shared/erp-schema";
import { createBoltaClient } from "../bolta-client";
import { DbIssueLedger, processBill } from "./bill-issue";
import { invalidateMasterBills, invalidateOwnerBills } from "./billing-records";
import { BillingService } from "./billing-service";
import { registerTaxInvoiceRoutes } from "./routes";
import { fixtureDatabase } from "./test-helpers/billing-fixture";

function setup(mode = "erp") {
  const memory = fixtureDatabase(),
    owner = randomUUID(),
    member = randomUUID(),
    clientId = randomUUID();
  const flags = {
    mode,
    at: Date.parse("2026-11-30T00:00:00Z"),
    due: "2026-12-10",
    post: "ok",
    status: "accepted",
    detail: "ok",
  };
  const calls: { path: string; method: string; reference: string | null; body: any }[] = [];
  memory
    .rows(erpStaff)
    .push(
      { id: owner, name: "대표", role: "owner", active: true },
      { id: member, name: "직원", role: "member", active: true },
    );
  memory.rows(erpClients).push({
    id: clientId,
    name: "테스트 거래처",
    status: "진행중",
    legalName: "가상상호",
    businessNumber: "5748802211",
    representative: "담당자",
    invoiceEmail: "test@example.invalid",
  });
  const bolta = createBoltaClient({
    apiKey: "test_fixture",
    baseUrl: "https://fixture.invalid",
    fetchImpl: async (url, options) => {
      const u = new URL(String(url)),
        path = u.pathname,
        method = String(options?.method),
        headers = new Headers(options?.headers);
      const reference = headers.get("Bolta-Client-Reference-Id") ?? u.searchParams.get("clientReferenceId");
      calls.push({ path, method, reference, body: options?.body ? JSON.parse(String(options.body)) : null });
      const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status });
      if (path === "/v1/taxInvoiceIssueDueDates")
        return flags.due === "outage" ? json({}, 503) : json({ date: u.searchParams.get("date"), issueDueDate: flags.due });
      if (method === "POST") {
        const bill = memory.rows(erpBills).find((b) => b.boltaReference === reference);
        assert.equal(bill?.status, "issuing", "참조 커밋이 POST보다 먼저");
        assert.equal(memory.rows(erpApprovals).find((a) => a.billId === bill.id)?.state, "consumed");
        if (flags.post === "points") return json({ code: "INSUFFICIENT_POINTS" }, 402);
        if (flags.post === "unknown") return json({}, 503);
        if (flags.post.startsWith("http-")) {
          const [, status, code] = flags.post.split("-");
          return json(code ? { code } : {}, Number(status));
        }
        if (flags.post === "invalid") return json({ code: "INVALID_REQUEST" }, 400);
        return json({ issuanceKey: "issuance-1" });
      }
      if (path.endsWith("/issue/status")) {
        if (flags.status === "absent") return json({ code: "NOT_FOUND" }, 404);
        if (flags.status === "outage") return json({}, 500);
        if (flags.status === "rejected")
          return json({ clientReferenceId: reference, status: "FAILED", message: "발행 거절" });
        if (flags.status === "tracked") return json({ clientReferenceId: reference, status: "PROCESSING" });
        if (flags.status === "points-key")
          return json({ clientReferenceId: reference, issuanceKey: "issuance-1", failure: { code: "INSUFFICIENT_POINTS" } });
        if (flags.status === "points") return json({ clientReferenceId: reference, failure: { message: "포인트 부족" } });
        return json({ clientReferenceId: reference, issuanceKey: "issuance-1", status: "ACCEPTED" });
      }
      assert.equal(path, "/v1/taxInvoices/issuance-1");
      return flags.detail === "ok"
        ? json({ issuanceKey: "issuance-1", ntsTransactionId: "NTS-FIXTURE", issuedAt: "2026-11-30T01:00:00Z" })
        : json({}, 404);
    },
  });
  const rt = { mode: () => flags.mode, now: () => new Date(flags.at), bolta: () => bolta };
  const service = new BillingService(memory.db, rt);
  const input = {
    requestKey: randomUUID(),
    title: "월 청구",
    clientId,
    itemName: "관리",
    taxType: "TAXABLE" as const,
    supplyMonth: "2026-11-01",
    supplyAmount: 10005,
  };
  const make = async (taxType: "TAXABLE" | "TAX_FREE" = "TAXABLE") =>
    (await service.create(member, { ...input, requestKey: randomUUID(), taxType })).id;
  const request = async (id: string, requester = member) => {
    const bill = memory.rows(erpBills).find((b) => b.id === id)!;
    return (
      await service.request(id, requester, {
        requestKey: randomUUID(),
        expectedVersion: bill.contentVersion,
        duplicateIds: [],
      })
    ).id;
  };
  return {
    ...memory,
    flags,
    rt,
    service,
    calls,
    clientId,
    owner,
    member,
    input,
    make,
    request,
    posts: () => calls.filter((c) => c.method === "POST"),
    bill: (id: string) => memory.rows(erpBills).find((b) => b.id === id)!,
    approval: (id: string) => memory.rows(erpApprovals).find((a) => a.id === id)!,
  };
}

for (const taxType of ["TAXABLE", "TAX_FREE"] as const)
  test("승인 커밋 → 선점 커밋 → 저장한 " + taxType + " 본문 POST 1회 → 원래 키로 완료", async () => {
    const f = setup(),
      id = await f.make(taxType),
      a = await f.request(id);
    const saved = f.approval(a).snapshot;
    assert.equal(saved.invoice.date, "2026-11-30");
    assert.equal(saved.invoice.items[0].tax, taxType === "TAXABLE" ? 1001 : null);
    assert.equal(saved.invoice.purpose, "CLAIM");
    await assert.rejects(f.service.decide(a, f.member, "approve", { expectedVersion: 1 }), { status: 403 });
    const decisions = await Promise.all([1, 2].map(() => f.service.decide(a, f.owner, "approve", { expectedVersion: 1 })));
    assert.ok(decisions.some((d) => d.status === "issuing"));
    assert.equal(f.posts().length, 1);
    assert.deepEqual(f.posts()[0].body, saved.invoice);
    const attempt = structuredClone(f.rows(erpBillIssueAttempts)[0]);
    assert.equal(attempt.reference, f.posts()[0].reference);
    f.flags.due = "2026-11-29";
    await f.service.retry(id, f.owner, true, { expectedVersion: 1 });
    assert.equal(f.bill(id).status, "issued");
    assert.equal(f.bill(id).ntsTransactionId, "NTS-FIXTURE");
    assert.equal(
      await new DbIssueLedger(f.db, f.rt).record(attempt as never, { kind: "failed", message: "늦은 실패" }),
      "skipped",
    );
    assert.equal(f.bill(id).status, "issued");
    await assert.rejects(f.service.transition(id, f.owner, "cancel", { expectedVersion: 1, reason: "금액 정정" }), {
      status: 409,
    });
    assert.equal(f.posts().length, 1);
  });

for (const mode of ["notion", "off"])
  test(mode + " 웹 승인·재시도 POST 0회, ERP 크론 전환 시 미선점·발행 중 복구", async () => {
    const f = setup(mode),
      id = await f.make(),
      a = await f.request(id);
    await f.service.decide(a, f.owner, "approve", { expectedVersion: 1 });
    await f.service.retry(id, f.owner, false, { expectedVersion: 1 });
    assert.equal(f.bill(id).status, "approved");
    assert.equal(f.posts().length, 0);
    f.flags.mode = "erp";
    let handler!: RequestHandler;
    let legacy = 0;
    const app = {
      get: (_p: string, h: RequestHandler) => {
        handler = h;
      },
      post: () => {},
    } as unknown as Express;
    registerTaxInvoiceRoutes(
      app,
      async () => {
        legacy++;
        throw Error();
      },
      { ERP_TAX_ISSUE_MODE: "erp", CRON_SECRET: "test-cron" },
      () => f.service.sync(),
    );
    const call = async () => {
      let result: any;
      const res = {
        set() {
          return this;
        },
        json(v: unknown) {
          result = v;
          return this;
        },
      };
      await handler(
        { method: "GET", get: (k: string) => (k === "Authorization" ? "Bearer test-cron" : undefined) } as never,
        res as never,
        () => {},
      );
      return result;
    };
    assert.equal((await call()).issued, 1);
    assert.equal((await call()).completed, 1);
    assert.equal(f.bill(id).status, "issued");
    assert.equal(legacy, 0);
    assert.equal(f.posts().length, 1);
  });

test("요청 키 재전송과 내용 충돌, 중복 경고 확인, 수신 이메일 검사", async () => {
  const f = setup("off");
  const { id } = await f.service.create(f.member, f.input);
  assert.equal((await f.service.create(f.member, f.input)).id, id);
  await assert.rejects(f.service.create(f.member, { ...f.input, title: "다른 청구" }), { status: 409 });
  const prior = await f.make();
  Object.assign(f.bill(prior), { status: "issued", ntsTransactionId: "과거번호" });
  const preview = await f.service.preview(id, f.member);
  assert.deepEqual(
    preview.duplicates.map((d) => d.id),
    [prior],
  );
  const input = { expectedVersion: 1, requestKey: randomUUID(), duplicateIds: [] as string[] };
  await assert.rejects(f.service.request(id, f.member, input), { status: 409 });
  f.rows(erpClients)[0].invoiceEmail = null;
  await assert.rejects(f.service.preview(id, f.member), /수신 이메일/);
  f.rows(erpClients)[0].invoiceEmail = "client@example.invalid";
  input.duplicateIds = [prior];
  const first = await f.service.request(id, f.member, input);
  assert.deepEqual(await f.service.request(id, f.member, input), first);
  await assert.rejects(f.service.request(id, f.member, { ...input, duplicateIds: [] }), { status: 409 });
});

test("자기승인 재확인·사유 및 활동, 대표 승인 철회와 반려/승인 경합", async () => {
  const f = setup("off"),
    id = await f.make(),
    a = await f.request(id, f.owner);
  for (const fields of [{}, { reason: "대조 완료" }, { reconfirmed: true as const }])
    await assert.rejects(f.service.decide(a, f.owner, "approve", { expectedVersion: 1, ...fields }), { status: 400 });
  await f.service.decide(a, f.owner, "approve", { expectedVersion: 1, reason: "수신처 대조", reconfirmed: true });
  assert.ok(f.rows(erpActivity).some((r) => r.note.includes("자기승인") && r.note.includes("수신처 대조")));
  await assert.rejects(f.service.transition(id, f.member, "withdraw", { expectedVersion: 1 }), { status: 403 });
  await f.service.transition(id, f.owner, "withdraw", { expectedVersion: 1 });
  assert.equal(f.approval(a).state, "closed");
  const second = await f.request(id);
  await assert.rejects(f.service.decide(second, f.owner, "reject", { expectedVersion: 2 }), { status: 400 });
  const decisions = await Promise.allSettled([
    f.service.decide(second, f.owner, "reject", { expectedVersion: 2, reason: "작업 내역 확인" }),
    f.service.decide(second, f.owner, "approve", { expectedVersion: 2 }),
  ]);
  assert.equal(decisions.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(f.approval(second).state, "rejected");
  assert.equal(f.bill(id).status, "draft");
  assert.equal(f.bill(id).contentVersion, 3);
  assert.equal(f.posts().length, 0);
});

test("청구 수정·거래처/현장 변경·승인자 권한 상실은 같은 트랜잭션에서 결재를 닫는다", async () => {
  const f = setup("off"),
    id = await f.make(),
    a = await f.request(id);
  await f.service.patch(id, f.member, { expectedStatus: "requested", expectedVersion: 1, itemName: "변경" });
  assert.equal(f.approval(a).state, "closed");
  await assert.rejects(
    f.service.patch(id, f.member, { expectedVersion: 1, expectedStatus: "draft", title: "오래된 편집" }),
    { status: 409 },
  );
  const b = await f.request(id);
  await f.service.decide(b, f.owner, "approve", { expectedVersion: 2 });
  await f.db.transaction((tx) => invalidateMasterBills(tx, "client", f.clientId, { invoiceEmail: true }, f.owner));
  assert.equal(f.approval(b).state, "closed");
  assert.equal(f.bill(id).contentVersion, 3);
  const c = await f.request(id);
  await f.db.transaction((tx) => invalidateOwnerBills(tx, f.owner, f.member));
  assert.equal(f.approval(c).state, "closed");
  assert.equal(f.bill(id).contentVersion, 4);
  f.bill(id).siteId = randomUUID();
  await f.db.transaction((tx) => invalidateMasterBills(tx, "site", f.bill(id).siteId, { name: true }, f.owner));
  assert.equal(f.bill(id).contentVersion, 5);
  assert.equal(f.posts().length, 0);
});

test("요청자는 철회, 미발행 청구는 사유와 함께 취소, 취소 뒤 편집 불가", async () => {
  const f = setup(),
    id = await f.make(),
    a = await f.request(id);
  await f.service.transition(id, f.member, "withdraw", { expectedVersion: 1 });
  assert.equal(f.approval(a).state, "closed");
  await assert.rejects(f.service.transition(id, f.owner, "cancel", { expectedVersion: 2 }), { status: 400 });
  await f.service.transition(id, f.member, "cancel", { expectedVersion: 2, reason: "거래 취소" });
  assert.equal(f.bill(id).status, "cancelled");
  await assert.rejects(f.service.patch(id, f.member, { expectedStatus: "cancelled", expectedVersion: 3, title: "수정" }), {
    status: 409,
  });
});

for (const post of ["points", "invalid", "unknown"])
  test(post + " 접수 불명은 같은 참조 대조만, 명백한 미접수 30분 후에만 실패", async () => {
    const f = setup(),
      id = await f.make(),
      a = await f.request(id);
    f.flags.post = post;
    f.flags.status = "outage";
    await f.service.decide(a, f.owner, "approve", { expectedVersion: 1 });
    const ref = f.bill(id).boltaReference;
    if (post !== "unknown") assert.ok(f.calls.some((c) => c.method === "GET" && c.reference === ref));
    f.flags.status = "points";
    await f.service.retry(id, f.owner, true, { expectedVersion: 1 });
    assert.equal(f.bill(id).status, "issuing");
    f.flags.status = "absent";
    f.flags.at += 1799999;
    await f.service.retry(id, f.owner, false, { expectedVersion: 1 });
    assert.equal(f.bill(id).status, "issuing");
    f.flags.at++;
    await f.service.retry(id, f.owner, true, { expectedVersion: 1 });
    assert.equal(f.bill(id).status, "failed");
    assert.equal(f.posts().length, 1);
    assert.ok(f.calls.filter((c) => c.reference).every((c) => c.reference === ref));
    f.flags.status = "outage";
    await assert.rejects(f.service.transition(id, f.owner, "reopen", { reason: "원인 확인", expectedVersion: 1 }), {
      status: 409,
    });
    f.flags.status = "absent";
    await f.service.transition(id, f.owner, "reopen", { reason: "충전 완료", expectedVersion: 1 });
    assert.equal(f.bill(id).status, "draft");
    assert.equal(f.bill(id).boltaReference, null);
    assert.equal(f.rows(erpBillIssueAttempts)[0].reference, ref);
  });

test("마감 조회 장애는 대기 유지, 기한 경과 승인 차단 및 원래 요청 종료", async () => {
  const f = setup(),
    id = await f.make(),
    a = await f.request(id);
  f.flags.due = "outage";
  await assert.rejects(f.service.decide(a, f.owner, "approve", { expectedVersion: 1 }), { status: 503 });
  assert.equal(f.approval(a).state, "pending");
  f.flags.due = "2026-11-29";
  await assert.rejects(f.service.decide(a, f.owner, "approve", { expectedVersion: 1 }), { status: 409 });
  assert.equal(f.approval(a).state, "closed");
  assert.match(f.approval(a).closedReason, /마감 경과/);
  assert.equal(f.bill(id).status, "draft");
  assert.equal(f.posts().length, 0);
});

test("선점 커밋 실패 뒤 승인 보존, 마감 당일 미선점 복구 경합도 POST 1회", async () => {
  const f = setup(),
    id = await f.make(),
    a = await f.request(id);
  f.flags.due = "2026-11-30";
  f.failCommitWhen((s) => s.erp_bills.some((b) => b.status === "issuing"));
  const result = await f.service.decide(a, f.owner, "approve", { expectedVersion: 1 });
  assert.equal(result.status, "approved");
  assert.equal(f.rows(erpBillIssueAttempts).length, 0);
  assert.equal(f.posts().length, 0);
  await Promise.all([f.service.sync(), f.service.retry(id, f.owner, false, { expectedVersion: 1 })]);
  assert.equal(f.posts().length, 1);
  assert.equal(f.rows(erpBillIssueAttempts).length, 1);
});

test("이관 review는 대표가 증거로 해결하고 진행 중 참조에는 POST할 수 없다", async () => {
  const f = setup(),
    id = await f.make(),
    input = {
      expectedVersion: 1,
      target: "issuing" as const,
      environment: "test" as const,
      reason: "원본 접수 대조",
      confirmed: true as const,
    };
  Object.assign(f.bill(id), { status: "review", sourceId: randomUUID(), boltaReference: "original" });
  f.rows(erpBillIssueAttempts).push({
    reference: "original",
    billId: id,
    origin: "notion",
    state: "review",
    environment: null,
    issuanceKey: null,
    startedAt: f.rt.now().toISOString(),
  });
  f.flags.status = "outage";
  await assert.rejects(f.service.resolve(id, f.owner, input), { status: 409 });
  f.flags.status = "accepted";
  f.flags.detail = "wait";
  await assert.rejects(f.service.resolve(id, f.member, input), { status: 403 });
  await f.service.resolve(id, f.owner, input);
  assert.equal(f.bill(id).status, "issuing");
  f.flags.detail = "ok";
  await f.service.sync();
  assert.equal(f.bill(id).status, "issued");
  assert.equal(f.posts().length, 0);
});

test("키 없이 먼저 확인한 접수는 30분 뒤 404에도 보존", async () => {
  const f = setup(),
    id = await f.make(),
    a = await f.request(id);
  f.flags.post = "invalid";
  f.flags.status = "tracked";
  await f.service.decide(a, f.owner, "approve", { expectedVersion: 1 });
  const accepted = f.rows(erpBillIssueAttempts)[0].acceptedAt;
  assert.ok(accepted);
  f.flags.at += 1800000;
  f.flags.status = "absent";
  await f.service.sync();
  assert.equal(f.rows(erpBillIssueAttempts)[0].acceptedAt, accepted);
  assert.equal(f.bill(id).status, "issuing");
  assert.equal(f.posts().length, 1);
});

test("포인트 부족 뒤 종결 실패 표기만으로 닫지 않고 실제 미접수를 확인", async () => {
  const f = setup(),
    id = await f.make(),
    a = await f.request(id);
  f.flags.post = "points";
  f.flags.status = "rejected";
  await f.service.decide(a, f.owner, "approve", { expectedVersion: 1 });
  assert.equal(f.bill(id).status, "issuing");
  assert.equal(f.rows(erpBillIssueAttempts)[0].pointsShortage, true);
  f.flags.at += 1800000;
  await f.service.sync();
  assert.equal(f.bill(id).status, "issuing");
  f.flags.status = "absent";
  await f.service.sync();
  assert.equal(f.bill(id).status, "failed");
  assert.equal(f.posts().length, 1);
});

test("승인 뒤 마감 경과·스냅숏 불일치·환경 변경은 선점 전에 무효화", async () => {
  for (const variation of ["마감", "내용", "환경"]) {
    const f = setup("off"),
      id = await f.make(),
      a = await f.request(id);
    await f.service.decide(a, f.owner, "approve", { expectedVersion: 1 });
    if (variation === "마감") f.flags.due = "2026-11-29";
    if (variation === "내용") f.rows(erpClients)[0].invoiceEmail = "updated@example.invalid";
    if (variation === "환경") f.approval(a).snapshot.environment = "live";
    f.flags.mode = "erp";
    await f.service.sync();
    assert.equal(f.bill(id).status, "draft");
    assert.equal(f.approval(a).state, "closed");
    assert.equal(f.posts().length, 0);
  }
});

test("실패 건의 취소, review의 완료·명백한 미발행·실패 종결", async () => {
  for (const target of ["issued", "draft", "failed"] as const) {
    const f = setup(),
      id = await f.make();
    Object.assign(f.bill(id), {
      status: "review",
      sourceId: randomUUID(),
      boltaKey: target === "issued" ? "issuance-1" : null,
    });
    const result = await f.service.resolve(id, f.owner, {
      expectedVersion: 1,
      target,
      confirmed: true,
      reason: "원본 장부와 대사",
      environment: "test",
    });
    assert.equal(result.status, target);
    if (target === "issued") assert.equal(f.bill(id).ntsTransactionId, "NTS-FIXTURE");
    if (target === "failed") {
      await f.service.transition(id, f.member, "cancel", { expectedVersion: 2, reason: "거래 종료" });
      assert.equal(f.bill(id).status, "cancelled");
    }
    assert.equal(f.posts().length, 0);
  }
});

test("같은 참조에서 포인트 오류와 키가 함께 오면 상세 완료 증거를 복구한다", async () => {
  const f = setup(),
    id = await f.make(),
    approval = await f.request(id);
  f.flags.post = "points";
  f.flags.status = "points-key";
  await f.service.decide(approval, f.owner, "approve", { expectedVersion: 1 });
  assert.equal(f.bill(id).status, "issued");
  assert.equal(f.bill(id).ntsTransactionId, "NTS-FIXTURE");
  assert.equal(f.posts().length, 1);
});

test("POST 뒤 접수 저장 커밋이 실패해도 원래 참조 조회로 복구한다", async () => {
  const f = setup(),
    id = await f.make(),
    a = await f.request(id);
  f.failCommitWhen((s) => s.erp_bill_issue_attempts.some((t) => t.issuanceKey === "issuance-1"));
  await f.service.decide(a, f.owner, "approve", { expectedVersion: 1 });
  assert.equal(f.bill(id).status, "issuing");
  assert.equal(f.bill(id).boltaKey, null);
  assert.equal((await f.service.sync()).completed, 1);
  assert.equal(f.bill(id).status, "issued");
  assert.equal(f.posts().length, 1);
});

for (const response of [
  "http-400",
  "http-400-HTTP_400",
  "http-400-NOT_FOUND",
  "http-404",
  "http-403-FORBIDDEN",
  "http-422-INVALID_FIELD",
]) {
  test(response + " POST 거절은 동일 참조를 조회하고 미접수가 확인될 때만 실패", async () => {
    const f = setup(),
      id = await f.make(),
      approval = await f.request(id);
    f.flags.post = response;
    f.flags.status = "outage";
    await f.service.decide(approval, f.owner, "approve", { expectedVersion: 1 });
    const reference = f.posts()[0].reference;
    const attempt = () => f.rows(erpBillIssueAttempts)[0];
    assert.deepEqual(
      f.calls.filter((c) => c.reference).map((c) => [c.method, c.reference]),
      [
        ["POST", reference],
        ["GET", reference],
      ],
    );
    assert.equal(f.bill(id).status, "issuing");
    f.flags.at += 30 * 60_000;
    f.flags.status = "rejected";
    await f.service.sync();
    assert.equal(f.bill(id).status, "issuing");
    assert.equal(attempt().nonReceiptConfirmedAt, null);
    f.flags.status = "absent";
    await f.service.sync();
    assert.equal(f.bill(id).status, "failed");
    assert.equal(attempt().nonReceiptConfirmedAt, f.rt.now().toISOString());
    attempt().failureReason = "운영 표시 문구 변경";
    f.flags.status = "outage";
    await assert.rejects(f.service.transition(id, f.member, "reopen", { expectedVersion: 1, reason: "다시 확인" }), {
      status: 409,
    });
    assert.equal(f.bill(id).boltaReference, reference);
    f.flags.status = "absent";
    await f.service.transition(id, f.member, "reopen", { expectedVersion: 1, reason: "미발송 대조" });
    assert.equal(f.bill(id).boltaReference, null);
    assert.equal(f.posts().length, 1);
  });
}

test("4xx 뒤 조회에서 키와 승인번호가 나오면 같은 건을 완료하고 재발행하지 않는다", async () => {
  const f = setup(),
    id = await f.make(),
    a = await f.request(id);
  f.flags.post = "http-404";
  await f.service.decide(a, f.owner, "approve", { expectedVersion: 1 });
  assert.equal(f.bill(id).status, "issued");
  assert.equal(f.bill(id).ntsTransactionId, "NTS-FIXTURE");
  assert.equal(f.rows(erpBillIssueAttempts)[0].nonReceiptConfirmedAt, null);
  assert.equal(f.posts().length, 1);
});

test("구형 실패 행과 자유문구는 미접수 증거가 아니다", async () => {
  const f = setup(),
    id = await f.make(),
    source = randomUUID(),
    reference = "원본-거절";
  Object.assign(f.bill(id), { status: "failed", sourceId: source, boltaReference: reference });
  f.rows(erpBillIssueAttempts).push({
    billId: id,
    reference,
    origin: "notion",
    state: "failed",
    environment: "test",
    issuanceKey: null,
    startedAt: "2026-11-29T00:00:00Z",
    failureReason: "미접수",
    nonReceiptConfirmedAt: null,
  });
  const body = { expectedVersion: 1, reason: "재확인" };
  f.flags.status = "outage";
  await assert.rejects(f.service.transition(id, f.member, "reopen", body), { status: 409 });
  assert.equal(f.bill(id).boltaReference, reference);
  f.flags.status = "absent";
  await f.service.transition(id, f.member, "reopen", body);
  assert.equal(f.bill(id).status, "draft");
  assert.equal(f.rows(erpBillIssueAttempts)[0].nonReceiptConfirmedAt, f.rt.now().toISOString());
  assert.equal(f.posts().length, 0);
});

function reviewInput(target: "draft" | "failed" | "issued" | "issuing") {
  return { expectedVersion: 1, target, environment: "test" as const, reason: "이관 자료 대조", confirmed: true as const };
}

test("이관 원본의 완료 표시·체크·참조·키·승인번호는 확인되지 않은 미발행 판정을 막는다", async () => {
  for (const field of [
    { notionStatus: "발행 완료" },
    { notionInvoiced: true },
    { notionReference: "original-ref" },
    { boltaReference: "stored-ref" },
    { boltaKey: "issuance-1" },
    { ntsTransactionId: "이미 기록된 번호" },
  ]) {
    for (const target of ["draft", "failed"] as const) {
      const f = setup(),
        id = await f.make();
      Object.assign(f.bill(id), { status: "review", sourceId: randomUUID(), ...field });
      f.flags.at += 3600000;
      f.flags.status = "outage";
      f.flags.detail = "wait";
      await assert.rejects(f.service.resolve(id, f.owner, reviewInput(target)), { status: 409 });
      f.flags.status = "rejected";
      await assert.rejects(f.service.resolve(id, f.owner, reviewInput(target)), { status: 409 });
      assert.equal(f.bill(id).status, "review");
      assert.equal(f.posts().length, 0);
    }
  }
});

test("빈 참조 원본은 노션 UUID의 합성 참조로 대조하고 유예 후 미접수 시각을 기록한다", async () => {
  for (const target of ["draft", "failed"] as const) {
    const f = setup(),
      id = await f.make(),
      source = randomUUID(),
      reference = "erp-" + source.replaceAll("-", "");
    Object.assign(f.bill(id), { status: "review", sourceId: source, notionInvoiced: true });
    f.flags.status = "absent";
    f.flags.at += 1799999;
    await assert.rejects(f.service.resolve(id, f.owner, reviewInput(target)), { status: 409 });
    f.flags.at++;
    await f.service.resolve(id, f.owner, { ...reviewInput(target), reference });
    assert.equal(f.bill(id).status, target);
    const attempt = f.rows(erpBillIssueAttempts)[0];
    assert.equal(attempt.nonReceiptConfirmedAt, f.rt.now().toISOString());
    assert.equal(attempt.reference, reference);
    assert.equal(f.bill(id).notionInvoiced, true);
    assert.ok(f.calls.every((c) => c.method === "GET" && c.reference === reference));
  }
});

test("다른 청구의 식별자와 ERP UUID 합성 참조는 볼타 호출 전에 거절한다", async () => {
  const f = setup(),
    id = await f.make(),
    other = await f.make(),
    sourceId = randomUUID();
  Object.assign(f.bill(id), { status: "review", sourceId });
  f.rows(erpBillIssueAttempts).push({
    billId: other,
    reference: "다른-청구-참조",
    issuanceKey: "다른-키",
    origin: "notion",
    state: "review",
  });
  for (const fields of [
    { reference: "다른-청구-참조" },
    { reference: "erp-" + id.replaceAll("-", "") },
    { issuanceKey: "다른-키" },
  ])
    await assert.rejects(f.service.resolve(id, f.owner, { ...reviewInput("issued"), ...fields }), { status: 409 });
  await assert.rejects(f.service.resolve(id, f.member, reviewInput("issued")), { status: 403 });
  assert.equal(f.calls.length, 0);
  assert.equal(f.bill(id).status, "review");
});

test("해당 청구의 이관 시도에만 남은 키와 참조는 서버가 복구하고 같은 환경에서만 조회한다", async () => {
  const f = setup(),
    id = await f.make();
  Object.assign(f.bill(id), { status: "review", sourceId: randomUUID() });
  f.rows(erpBillIssueAttempts).push({
    billId: id,
    reference: "검증된-원본",
    issuanceKey: "issuance-1",
    origin: "notion",
    state: "review",
    environment: "test",
    startedAt: "2026-11-28T00:00:00Z",
  });
  for (const extra of [{ issuanceKey: "다른-키" }, { reference: "다른-참조" }, { environment: "live" as const }])
    await assert.rejects(f.service.resolve(id, f.owner, { ...reviewInput("issued"), ...extra }), { status: 409 });
  assert.equal(f.calls.length, 0);
  await f.service.resolve(id, f.owner, reviewInput("issued"));
  assert.equal(f.bill(id).ntsTransactionId, "NTS-FIXTURE");
  assert.equal(f.calls[0].reference, "검증된-원본");
  assert.equal(f.posts().length, 0);
});

test("일시중지·종료 거래처 변경은 요청/승인 무효, 미리보기와 새 요청 차단", async () => {
  for (const status of ["일시중지", "종료"]) {
    const f = setup("off"),
      id = await f.make(),
      id2 = await f.make(),
      a = await f.request(id),
      b = await f.request(id2);
    await f.service.decide(b, f.owner, "approve", { expectedVersion: 1 });
    f.rows(erpClients)[0].status = status;
    await f.db.transaction((tx) => invalidateMasterBills(tx, "client", f.clientId, { status: ["진행중", status] }, f.owner));
    for (const bill of [id, id2]) {
      assert.equal(f.bill(bill).status, "draft");
      assert.equal(f.bill(bill).contentVersion, 2);
      await assert.rejects(f.service.preview(bill, f.member), /진행중/);
      await assert.rejects(f.request(bill), /진행중/);
    }
    for (const approval of [a, b]) assert.equal(f.approval(approval).state, "closed");
    assert.equal(f.posts().length, 0);
  }
});

test("거래처 중단을 선점 전과 POST 직전에 확인하고 발행 중 건은 기존 참조만 대조한다", async () => {
  const f = setup("off"),
    id = await f.make(),
    a = await f.request(id);
  await f.service.decide(a, f.owner, "approve", { expectedVersion: 1 });
  f.flags.mode = "erp";
  f.rows(erpClients)[0].status = "종료";
  await f.service.sync();
  assert.equal(f.bill(id).status, "draft");
  assert.equal(f.rows(erpBillIssueAttempts).length, 0);
  f.rows(erpClients)[0].status = "진행중";
  const second = await f.request(id);
  f.flags.mode = "off";
  await f.service.decide(second, f.owner, "approve", { expectedVersion: 2 });
  f.flags.mode = "erp";
  class StopAfterClaim extends DbIssueLedger {
    override async claim(...args: Parameters<DbIssueLedger["claim"]>) {
      const claimed = await super.claim(...args);
      f.rows(erpClients)[0].status = "일시중지";
      return claimed;
    }
  }
  await processBill(id, new StopAfterClaim(f.db, f.rt), f.rt);
  assert.equal(f.bill(id).status, "issuing");
  assert.equal(f.posts().length, 0);
  await f.service.sync();
  assert.equal(f.bill(id).status, "issued");
  assert.equal(f.posts().length, 0);
});

test("승인 미리보기·요청 원문·현재 내용은 공급자 공개 필드만 반환하고 POST는 원본을 사용한다", async () => {
  const f = setup(),
    id = await f.make(),
    a = await f.request(id),
    saved = f.approval(a).snapshot;
  const detail = await f.service.approval(a, f.owner),
    preview = await f.service.preview(id, f.member);
  const expected = ["businessItem", "businessType", "organizationName"];
  for (const view of [preview.snapshot, detail.snapshot, detail.current!])
    assert.deepEqual(Object.keys(view.invoice.supplier).sort(), expected);
  assert.equal(detail.matchesRequest, true);
  const originalEmail = saved.invoice.supplier.manager.email;
  f.approval(a).snapshot.invoice.supplier.manager.email = "changed@example.invalid";
  assert.equal((await f.service.approval(a, f.owner)).matchesRequest, false);
  f.approval(a).snapshot.invoice.supplier.manager.email = originalEmail;
  await f.service.decide(a, f.owner, "approve", { expectedVersion: 1 });
  const posted = f.posts()[0].body.supplier;
  assert.ok(posted.identificationNumber);
  assert.equal(posted.manager.email, originalEmail);
  assert.deepEqual(posted, saved.invoice.supplier);
});

test("review·failed의 해소가 거절되어도 먼저 확인한 접수는 다음 404에 지워지지 않는다", async () => {
  for (const state of ["review", "failed"] as const) {
    const f = setup(),
      id = await f.make(),
      reference = "원본-기록";
    Object.assign(f.bill(id), { status: state, sourceId: randomUUID(), boltaReference: reference, notionInvoiced: true });
    f.rows(erpBillIssueAttempts).push({
      billId: id,
      reference,
      origin: "notion",
      state,
      environment: "test",
      issuanceKey: null,
      startedAt: "2026-11-29T00:00:00Z",
    });
    const release = () =>
      state === "review"
        ? f.service.resolve(id, f.owner, reviewInput("draft"))
        : f.service.transition(id, f.owner, "reopen", { expectedVersion: 1, reason: "원본 대조" });
    f.flags.status = "tracked";
    if (state === "review") await assert.rejects(release(), { status: 409 });
    else await release();
    assert.ok(f.rows(erpBillIssueAttempts)[0].acceptedAt);
    f.flags.status = "absent";
    await assert.rejects(release(), { status: 409 });
    // A failed bill whose reference turns out to be received resumes tracking instead of staying failed.
    assert.equal(f.bill(id).status, state === "review" ? "review" : "issuing");
    assert.equal(f.rows(erpBillIssueAttempts)[0].nonReceiptConfirmedAt, null);
  }
});

test("접수 응답을 받은 뒤의 종결 실패에는 미접수 표시를 기록하거나 발행키를 지울 수 없다", async () => {
  const f = setup(),
    id = await f.make(),
    a = await f.request(id);
  await f.service.decide(a, f.owner, "approve", { expectedVersion: 1 });
  assert.equal(f.rows(erpBillIssueAttempts)[0].postAcknowledged, true);
  f.flags.status = "rejected";
  await f.service.sync();
  assert.equal(f.bill(id).status, "failed");
  assert.equal(f.rows(erpBillIssueAttempts)[0].nonReceiptConfirmedAt, null);
  f.flags.status = "absent";
  await assert.rejects(f.service.transition(id, f.owner, "reopen", { expectedVersion: 1, reason: "원본 확인" }), {
    status: 409,
  });
  assert.equal(f.bill(id).boltaKey, "issuance-1");
  assert.equal(f.posts().length, 1);
});

for (const [status, detail, expected] of [
  ["tracked", "ok", "issuing"],
  ["accepted", "missing", "issuing"],
  ["accepted", "ok", "issued"],
  ["absent", "ok", "draft"],
] as const)
  test(`실패 재오픈 재조회 ${status}/${detail} → ${expected}, 같은 참조만 대조하고 새 POST 없음`, async () => {
    const f = setup(),
      id = await f.make(),
      a = await f.request(id);
    f.flags.post = "unknown";
    f.flags.status = "outage";
    await f.service.decide(a, f.owner, "approve", { expectedVersion: 1 });
    const ref = f.bill(id).boltaReference;
    f.flags.status = "absent";
    f.flags.at += 30 * 60_000;
    await f.service.sync();
    assert.equal(f.bill(id).status, "failed");
    Object.assign(f.flags, { status, detail });
    await f.service.transition(id, f.member, "reopen", { expectedVersion: f.bill(id).contentVersion, reason: "재조회" });
    const attempt = () => f.rows(erpBillIssueAttempts)[0];
    const same = () => {
      assert.equal(f.posts().length, 1);
      assert.equal(f.rows(erpBillIssueAttempts).length, 1);
      assert.ok(f.calls.filter((c) => c.reference).every((c) => c.reference === ref));
    };
    assert.equal(f.bill(id).status, expected);
    same();
    if (expected === "draft") return assert.equal(f.bill(id).boltaReference, null);
    assert.equal(f.bill(id).boltaReference, ref);
    assert.ok(attempt().acceptedAt);
    assert.equal(attempt().nonReceiptConfirmedAt, null);
    assert.equal(attempt().failureReason, null);
    assert.equal(f.bill(id).issueError, null);
    assert.ok(f.rows(erpActivity).some((r) => r.entityId === id && r.note.startsWith("재조회로 접수 확인")));
    if (expected === "issuing") {
      assert.equal(attempt().state, "pending");
      assert.equal(attempt().endedAt, null);
      assert.equal(f.bill(id).boltaKey, detail === "missing" ? "issuance-1" : null);
      Object.assign(f.flags, { status: "accepted", detail: "ok" });
      await f.service.sync();
    }
    assert.equal(f.bill(id).status, "issued");
    assert.equal(f.bill(id).ntsTransactionId, "NTS-FIXTURE");
    assert.equal(f.bill(id).issuedAt, "2026-11-30T01:00:00.000Z");
    assert.equal(attempt().state, "completed");
    same();
  });

function linkedApprovalFixture(mode = "erp") {
  const f = setup(mode);
  const user = "U12345678", memberUser = "U98765432";
  f.rows(erpStaff).find(r => r.id === f.owner)!.slackUserId = user;
  f.rows(erpStaff).find(r => r.id === f.member)!.slackUserId = memberUser;
  const click = {slackUserId:user, team:"T100", channel:"D100", ts:"123.456", expectedVersion:1};
  const make = async (self = false) => {
    const bill = await f.make(), id = await f.request(bill,self ? f.owner : f.member);
    await f.service.delivery.record(id,{action:"bind",user,version:1,team:click.team,channel:click.channel,ts:click.ts});
    return {id,bill};
  };
  return {...f,makeApproval:make,click,user,memberUser};
}
test("슬랙 결재는 원 DM·워크스페이스·버전·활성 owner 연결을 재검사한다",async()=>{
  const f = linkedApprovalFixture(), {id,bill} = await f.makeApproval();
  for (const patch of [{team:"T200"}, {channel:"D200"}, {ts:"123.457"}, {slackUserId:f.memberUser}]) {
    await assert.rejects(f.service.decide(id,f.owner,"approve",{expectedVersion:1},{...f.click,...patch}),{status:403});
  }
  await assert.rejects(f.service.decide(id,f.member,"approve",{expectedVersion:1},{...f.click,slackUserId:f.memberUser}),{status:403});
  await assert.rejects(f.service.slackInteraction(id,f.owner,{...f.click,expectedVersion:2}),{status:409});
  const owner = f.rows(erpStaff).find(r=>r.id===f.owner)!;
  owner.lockedUntil="2099-01-01";
  await assert.rejects(f.service.slackInteraction(id,f.owner,f.click),{status:403});
  owner.lockedUntil=null;
  await f.service.patch(bill,f.member,{itemName:"수정 품목",expectedVersion:1,expectedStatus:"requested"});
  await assert.rejects(f.service.decide(id,f.owner,"approve",{expectedVersion:1},f.click),{status:409});
  assert.equal(f.posts().length,0);
});
test("슬랙 자기승인과 반려는 사유가 필요하며 승인 기록에 직원·버전·경로·자기승인 여부가 남는다",async()=>{
  const f = linkedApprovalFixture("notion"), {id} = await f.makeApproval(true);
  for (const decision of ["approve","reject"] as const)
    await assert.rejects(f.service.decide(id,f.owner,decision,{expectedVersion:1,reconfirmed:true},f.click),{status:400});
  const result = await f.service.decide(id,f.owner,"approve",{expectedVersion:1,reconfirmed:true,reason:"요청서와 수신처 대조"},f.click);
  assert.equal(result.status,"approved");
  const audit = f.rows(erpActivity).find(r=>r.entityId===id && r.action==="approve")!;
  assert.equal(audit.staffId,f.owner);
  assert.deepEqual(audit.changes.version,[null,1]);
  assert.match(audit.note,/via: slack[\s\S]*자기승인[\s\S]*수신처/);
  assert.equal(f.approval(id).decisionVia,"slack");
  assert.equal(f.posts().length,0);
});
for (const source of ["슬랙 중복 클릭","웹·슬랙 경합"] as const) test(source+"은 결정과 발행을 각각 1회만 기록한다",async()=>{
  const f=linkedApprovalFixture(), {id}=await f.makeApproval();
  const decide=(slack:boolean)=>f.service.decide(id,f.owner,"approve",{expectedVersion:1},slack ? f.click : undefined);
  const results=await Promise.allSettled([decide(true),decide(source==="슬랙 중복 클릭")]);
  assert.ok(results.some(r=>r.status==="fulfilled"));
  assert.equal(f.rows(erpActivity).filter(r=>r.entityId===id && r.action==="approve").length,1);
  assert.equal(f.rows(erpBillIssueAttempts).length,1);
  assert.equal(f.posts().length,1);
  await assert.rejects(decide(true),{status:409});
  assert.equal(f.posts().length,1);
});
test("슬랙 초안 등록은 확인 후 변경된 수신처·중복 건을 재검사하고 같은 등록 키를 한 번만 저장한다",async()=>{
  const f=linkedApprovalFixture("notion");
  const input={...f.input,itemName:"관리"};
  const preview=()=>f.service.draftPreview(f.member,f.memberUser,input);
  const save=(fingerprint:string)=>f.service.create(f.member,input,{user:f.memberUser,fingerprint});
  const original=await preview();
  assert.deepEqual([original.summary.supplyAmount,original.summary.taxAmount,original.summary.totalAmount],[10005,1001,11006]);
  f.rows(erpClients)[0].invoiceEmail="new@example.invalid";
  await assert.rejects(save(original.fingerprint),{status:409});
  const beforeDuplicate=await preview();
  const prior=await f.make();
  Object.assign(f.bill(prior),{status:"issued",ntsTransactionId:"이전번호"});
  await assert.rejects(save(beforeDuplicate.fingerprint),{status:409});
  const current=await preview();
  assert.deepEqual(current.duplicates.map(r=>r.id),[prior]);
  const [first, repeated] = await Promise.all([save(current.fingerprint),save(current.fingerprint)]);
  assert.deepEqual(first,repeated);
  assert.equal(f.rows(erpBills).length,2);
});

test("두 품목 초안과 승인 요청을 한 번에 커밋하고 실제 슬랙 버튼 경로에서 두 줄 본문을 한 번만 발행한다",async()=>{
  const {createApprovalBot}=await import("../slack/approvals");
  const f=linkedApprovalFixture();
  const {itemName:_name,supplyAmount:_supply,...fields}=f.input;
  const lines=[{name:"정원작업",supplyAmount:18000},{name:"정원 부자재 (돌, 나무 등)",supplyAmount:18000}];
  const draft={...fields,lineItems:lines};
  const preview=await f.service.draftPreview(f.member,f.memberUser,draft,true);
  const context={user:f.memberUser,fingerprint:preview.fingerprint};
  const saved=await f.service.createAndRequest(f.member,draft,context,[]);
  assert.deepEqual(await f.service.createAndRequest(f.member,draft,context,[]),saved);
  const {id,approvalId}=saved;
  assert.equal(f.bill(id).itemName,lines[0].name);assert.equal(f.bill(id).supplyAmount,36000);
  assert.equal(f.bill(id).status,"requested");assert.equal(f.posts().length,0);
  const {team,channel,ts}=f.click;
  await f.service.delivery.record(approvalId,{action:"bind",team,channel,ts,user:f.user,version:1});
  const web={chat:{async update(){return {ok:true};},async postEphemeral(){return {ok:true};}}};
  const bot=createApprovalBot(web as never,team,{
    async decide(approval,decision,click,reason){await f.service.decide(approval,f.owner,decision,{expectedVersion:click.expectedVersion,reason},click);},
    async notice(){return {id:approvalId,version:1,pending:false,state:"승인",user:f.user,self:false,owner:"대표",requester:"직원",
      summary:preview.summary,rendered:null,location:{team,channel,ts,user:f.user},key:"consumed/issuing/1",issueStatus:"발행 중"} as never;},
    async record(){},async inspect(){throw Error();},async queue(){return {ids:[],after:null};},
  });
  const click=()=>bot.interact({async ack(){},body:{type:"block_actions",team:{id:team},user:{id:f.user},channel:{id:channel},message:{ts},
    actions:[{action_id:"erp_bill_approve",value:JSON.stringify({id:approvalId,version:1,self:false})}]}});
  await Promise.all([click(),click()]);
  assert.equal(f.posts().length,1);assert.deepEqual(f.posts()[0].body.items.map((i:any)=>[i.name,i.supplyCost,i.tax]),
    lines.map(l=>[l.name,18000,1800]));
  assert.equal(f.approval(approvalId).snapshotTotal,39600);assert.deepEqual(f.posts()[0].body,f.approval(approvalId).snapshot.invoice);
});
test("최대 16줄 및 양의 정수 검사, 줄별 반올림, 같은 합계의 품목 수정도 결재를 닫는다",async()=>{
  const f=setup("off"), {itemName,supplyAmount,...fields}=f.input;
  for (const lineItems of [[],Array(17).fill({name:"작업",supplyAmount:10}),[{name:"작업",supplyAmount:0}],[{name:"작업",supplyAmount:-1}]])
    await assert.rejects(f.service.create(f.member,{...fields,lineItems}));
  const lineItems=[{name:"작업",supplyAmount:5},{name:"부자재",supplyAmount:5}];
  const {id}=await f.service.create(f.member,{...fields,lineItems});
  assert.equal(f.bill(id).taxAmount,2);assert.equal(f.bill(id).totalAmount,12);
  const a=await f.request(id);await f.service.patch(id,f.member,{lineItems:lineItems.map(l=>({...l})),expectedStatus:"requested",expectedVersion:1});
  assert.equal(f.bill(id).contentVersion,1);
  await f.service.patch(id,f.member,{lineItems:[...lineItems].reverse(),expectedStatus:"requested",expectedVersion:1});
  assert.equal(f.bill(id).contentVersion,2);assert.equal(f.approval(a).state,"closed");
});
test("한 번에 등록·승인 요청 중 결재가 실패하면 초안·활동도 롤백한다",async()=>{
  const f=linkedApprovalFixture(), draft={...f.input};
  const preview=await f.service.draftPreview(f.member,f.memberUser,draft,true);
  await assert.rejects(f.service.createAndRequest(f.member,draft,{user:f.memberUser,fingerprint:preview.fingerprint},[randomUUID()]),{status:409});
  assert.equal(f.rows(erpBills).length,0);assert.equal(f.rows(erpActivity).length,0);
  f.rows(erpClients)[0].businessNumber=null;
  await assert.rejects(f.service.draftPreview(f.member,f.memberUser,draft,true),/사업자번호/);
});

for (const action of ["reject","withdraw","failed"] as const)
  test("1C 배분은 청구 "+action+"와 같은 트랜잭션에서 해제되며 미확정 발행 동안 유지된다",async()=>{
    const f=setup(),id=await f.make(),approval=await f.request(id),bankId=randomUUID();
    f.rows(erpBankTransactions).push({id:bankId,version:1});
    f.rows(erpBillBankMatches).push({id:randomUUID(),bankId,billId:id,allocatedAmount:8500,feeWon:500,method:"manual",releasedAt:null});
    await assert.rejects(f.service.patch(id,f.member,{expectedVersion:1,expectedStatus:"requested",supplyAmount:14000}),{status:409});
    const transition=()=>action==="reject"?f.service.decide(approval,f.owner,"reject",{expectedVersion:1,reason:"검수 반려"}):
      action==="withdraw"?f.service.transition(id,f.member,"withdraw",{expectedVersion:1}):
      f.service.retry(id,f.owner,true,{expectedVersion:1});
    if(action==="failed"){
      f.flags.detail="pending";await f.service.decide(approval,f.owner,"approve",{expectedVersion:1});
      assert.equal(f.bill(id).status,"issuing");assert.equal(f.rows(erpBillBankMatches)[0].releasedAt,null);
      f.flags.status="rejected";
    }
    f.failCommitWhen(s=>Boolean(s.erp_bill_bank_matches[0].releasedAt));
    await assert.rejects(transition);
    assert.equal(f.rows(erpBillBankMatches)[0].releasedAt,null);
    assert.equal(f.bill(id).status,action==="failed"?"issuing":"requested");
    await transition();
    const link=f.rows(erpBillBankMatches)[0];
    assert.equal(link.releaseReason,{reject:"bill_rejected",withdraw:"bill_withdrawn",failed:"bill_failed"}[action]);
    const auditRows = f.rows(erpActivity).filter(entry=>entry.changes?.matchId?.[1]===link.id);
    assert.deepEqual(auditRows.map(entry=>entry.note),[link.releaseReason,link.releaseReason]);
    assert.ok(link.releasedAt);assert.equal(f.rows(erpBankTransactions)[0].version,2);assert.equal(f.bill(id).paymentVersion,2);
  });

for (const decision of ["approve", "reject"] as const) {
  test(
    "오늘 36,000원 입금 → 두 줄 청구·수납·승인 요청 → " +
      (decision === "approve" ? "가짜 볼타 발행" : "반려 후 미배분 복원"),
    async () => {
      const { createBotWriteApi, createToolExecutor } = await import("../slack/erp-tools");
      const { createConfirmations } = await import("../slack/confirmations");
      const { answerQuestion } = await import("../slack/assistant");
      const { erpPaymentSettings } = await import("../../shared/erp-schema");
      const f = linkedApprovalFixture(), bankId = randomUUID(), team = "T100", channel = "D100", ts = "15.15";
      f.rows(erpPaymentSettings).push({ id: 1, partnerPhrases: [] });
      f.rows(erpBankTransactions).push({
        id: bankId,
        version: 1,
        direction: "in",
        amount: 36000,
        partyLabel: "가상정원",
        memoMasked: null,
      });
      f.rows(erpClients)[0].payerNames = "다른 별칭, 가상정원";
      let commit: Record<string, any> | undefined;
      const fake: typeof fetch = async (url, opts) => {
        const path = new URL(String(url)).pathname.replace("/api/erp/bot/", ""),
          body = opts?.body ? JSON.parse(String(opts.body)) : {};
        if (path === "deposits") {
          assert.equal(opts?.method,"POST"); assert.equal(new URL(String(url)).search,"");
          assert.equal(body.amount,36000); assert.ok(body.from);
          assert.equal(new Headers(opts?.headers).get("X-ERP-Slack-Team-Id"),team);
          return Response.json({
            items: [{
              id: bankId,
              bankVersion: 1,
              amount: 36000,
              remaining: 36000,
              state: "확인 필요",
              partyLabel: "가상정원",
              tradedOn: "2026-11-30",
              tradedTime: "09:01",
            }],
            total: 36000,
            count: 1,
            hasMore: false,
            hasStatement: true,
            lastTradedOn: "2026-11-30",
          });
        }
        if (path.endsWith("/payers")) return Response.json(await f.service.depositPayers(bankId));
        if (path === "billing/customer") {
          return Response.json(await f.service.billingCustomer(new URL(String(url)).searchParams.get("name")!));
        }
        if (path.startsWith("staff/by-slack/")) return Response.json({ name: "가상 직원", role: "member" });
        const {
          slackUserId: user,
          requestApproval,
          expectedStaffId,
          fingerprint,
          duplicateIds,
          deposit,
          ...draft
        } = body;
        assert.equal(user, f.memberUser);
        if (path === "bills/draft-preview") {
          return Response.json({
            staffId: f.member,
            ...await f.service.draftPreview(f.member, user, draft, requestApproval, deposit),
          });
        }
        assert.equal(path, "bills/create-and-request");
        assert.equal(expectedStaffId, f.member);
        commit = { draft, deposit, user, fingerprint, duplicateIds };
        await f.service.createAndRequest(f.member, draft, { user, fingerprint }, duplicateIds, deposit);
        return Response.json({ success: true });
      };
      const conf = { token: "fixture", baseUrl: "https://erp.invalid", team }, targets = new Map(), sent: any[] = [];
      const confirm = createConfirmations(
        {
          postMessage: async (p: any) => {
            sent.push(p);
            return { ok: true, channel, ts };
          },
          postEphemeral: async () => ({ ok: true }),
          update: async () => ({ ok: true }),
        },
        createBotWriteApi(fake, conf),
        Date.now,
        team,
      );
      let round = 0;
      const reply = await answerQuestion(
        [],
        "오늘 입금된 금액 중 36000원짜리 세금계산서 발행해줘. 정원작업·정원 부자재 각 18000원",
        async () => ({
          route: "primary",
          reply: {
            stop_reason: "tool_use",
            content: [{
              type: "tool_use",
              id: "r" + round,
              ...(++round === 1
                ? { name: "find_deposits", input: { today: true, amount: 36000 } }
                : {
                  name: "create_bill_from_deposit",
                  input: {
                    bankId,
                    items: [{ name: "정원작업", amount: 18000 }, { name: "정원 부자재", amount: 18000 }],
                    taxType: "TAXABLE",
                    supplyMonth: "2026-11-01",
                  },
                }),
            } as never],
          },
        }),
        createToolExecutor(f.memberUser, fake, conf, targets),
        "deposits",
        (tool) => confirm.propose(f.memberUser, { channel }, tool, targets),
      );
      assert.match(reply, /확인/);
      assert.equal(sent.length, 1);
      assert.match(JSON.stringify(sent), /32,728원/);
      assert.match(JSON.stringify(sent), /3,272원/);
      assert.match(JSON.stringify(sent), /가상정원/);
      assert.equal(f.rows(erpBills).length, 0);
      const button = sent[0].blocks.at(-1).elements[0];
      assert.equal(button.text.text, "등록하고 승인 요청");
      const click = (staff: string) =>
        confirm.interact({
          ack: async () => {},
          body: {
            type: "block_actions",
            team: { id: team },
            channel: { id: channel },
            user: { id: staff },
            message: { ts },
            actions: [button],
          },
        });
      await click(f.user);
      assert.equal(f.rows(erpBills).length, 0);
      f.locks.length=0;
      await Promise.all([click(f.memberUser), click(f.memberUser)]);
      const order=["lock erp_staff","lock erp_clients","lock erp_sites","insert erp_bills","insert erp_approvals","lock erp_bank_transactions"].map(k=>f.locks.indexOf(k));
      assert.ok(order.every((v,i)=>v>=0 && (i===0 || order[i-1]<v)),f.locks.join(" → "));
      const b = f.rows(erpBills)[0], a = f.rows(erpApprovals)[0], m = f.rows(erpBillBankMatches)[0];
      assert.ok(commit);
      assert.deepEqual([f.rows(erpBills).length, f.rows(erpApprovals).length, f.rows(erpBillBankMatches).length], [
        1,
        1,
        1,
      ]);
      assert.deepEqual([
        b.status,
        b.totalAmount,
        b.supplyAmount,
        b.taxAmount,
        m.allocatedAmount,
        m.origin,
        m.originApprovalId,
      ], ["requested", 36000, 32728, 3272, 36000, "deposit_bill", a.id]);
      assert.deepEqual(b.lineItems.map((l: any) => l.supplyAmount), [16364, 16364]);
      assert.equal(f.posts().length, 0);
      const retry = () =>
        f.service.createAndRequest(
          f.member,
          commit!.draft,
          { user: commit!.user, fingerprint: commit!.fingerprint },
          [],
          commit!.deposit,
        );
      await retry();
      assert.equal(f.rows(erpBillBankMatches).length, 1);
      await f.service.decide(a.id, f.owner, decision, {
        expectedVersion: 1,
        ...(decision === "reject" && { reason: "가상 검수 반려" }),
      });
      if (decision === "approve") {
        await f.service.retry(b.id, f.owner, true, { expectedVersion: 1 });
        assert.equal(f.bill(b.id).status, "issued");
        assert.deepEqual(f.posts()[0].body.items.map((i: any) => i.tax), [1636, 1636]);
        assert.equal(f.posts().length, 1);
      } else {
        assert.equal(f.rows(erpBillBankMatches)[0].releaseReason, "bill_rejected");
        assert.equal((await f.service.depositPayers(bankId)).remaining, 36000);
        await retry();
        assert.equal(f.rows(erpBillBankMatches).length, 1);
        assert.ok(f.rows(erpBillBankMatches)[0].releasedAt);
      }
    },
  );
}
test("선택한 입금 버전·출처가 바뀌면 새 청구·결재·짝을 남기지 않는다", async () => {
  const { erpPaymentSettings } = await import("../../shared/erp-schema"),
    f = linkedApprovalFixture(),
    bankId = randomUUID();
  f.rows(erpPaymentSettings).push({ id: 1, partnerPhrases: [] });
  const amount = 11006, source = { bankId, bankVersion: 1, amount };
  f.rows(erpBankTransactions).push({
    id: bankId,
    version: 1,
    direction: "in",
    amount,
    partyLabel: "가상",
    memoMasked: null,
  });
  const preview = await f.service.draftPreview(f.member, f.memberUser, f.input, true, source);
  f.rows(erpBankTransactions)[0].version = 2;
  const save = (ref: typeof source) =>
    f.service.createAndRequest(
      f.member,
      f.input,
      { user: f.memberUser, fingerprint: preview.fingerprint },
      [],
      ref,
    );
  await assert.rejects(save(source), { status: 409 });
  await assert.rejects(save({ ...source, bankVersion: 2 }), { status: 409 });
  assert.deepEqual([f.rows(erpBills).length, f.rows(erpApprovals).length, f.rows(erpBillBankMatches).length], [
    0,
    0,
    0,
  ]);
});
