import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { botNote, publicLabel, publicText } from "../../../shared/erp-validation";
import { readTool } from "../tool-reads";
import type { ErpStore } from "../store";
import { type Authority, supported } from "./oauth";

const id = randomUUID(),
  id2 = randomUUID(),
  staff: Authority = {
    role: "owner",
    staffId: id,
    scopes: supported,
    clientId: "client",
    connectionId: "grant",
    expiresAt: 2e9,
  };
const date = new Date("2026-06-30T15:00:00Z"), day = "2026-07-01";
const sensitive = {
  businessNumber: "PRIVATE",
  invoiceEmail: "PRIVATE",
  settlementAccountNumber: "PRIVATE",
  pgAdminUrl: "PRIVATE",
  siteAdminUrl: "PRIVATE",
  memo: "PRIVATE",
  balanceAfter: 88888,
  ntsTransactionId: "PRIVATE",
  url: "https://example.invalid",
  issueKey: "PRIVATE",
  paypleWithdrawal: true,
};
const run = (store: unknown, tool: Parameters<typeof readTool>[2], input: object = {}, actor = staff) =>
  readTool(store as ErpStore, actor, tool, input, "key", date);
function data(result: Awaited<ReturnType<typeof run>>) {
  const body = result.structuredContent as any;
  assert.deepEqual(body, JSON.parse(result.content[0].text));
  assert.doesNotMatch(
    result.content[0].text,
    /PRIVATE|example\.invalid|balanceAfter|ntsTransactionId|settlementAccountNumber|pgAdminUrl|siteAdminUrl|paypleWithdrawal/,
  );
  return body;
}
test("공개 자유문자는 이메일·비밀번호·업무 번호·URL·제어문자를 가리고 200자로 제한한다", () => {
  for (
    const raw of [
      "123-45-67890",
      "승인번호 abcd",
      "출입번호 1234",
      "패스워드 초록",
      "PASSWD spring",
      "pwd 1234",
      "현관은 왼쪽",
      "종료 후 7834 눌러 주세요",
      "방문 //office.example/path",
      "참고 office.example/path",
      "정원.한국/문서",
      "공동문 １２３４",
      "도어락 열쇠",
      "계좌 잔액 12만원",
      "예치금 출금 2만원",
      "010-1234-5678",
      "123456789012",
      "password: PRIVATE",
      "[누르기](https://example.invalid)",
    ]
  ) assert.equal(publicText(raw), "가림");
  assert.equal(publicText("문의 a.b+help@sub.example.invalid 부탁"), "문의 [이메일 가림] 부탁");
  assert.equal(publicText("앞\u0000\u200b\u202e뒤"), "앞뒤");
  assert.equal(Array.from(publicText("🌿".repeat(202))).length, 200);
  const old = "첫 줄\n" + "정원 ".repeat(100);
  assert.equal(botNote(old), old);
  assert.equal(Array.from(publicText(botNote(old)!)).length, 200);
  assert.equal(botNote("담당 test@example.invalid"), "가림");
  assert.equal(botNote("출입 키패드 4629"), "가림");
});
test("식별 이름은 도메인을 보존하고 이메일·계좌·비밀번호를 가리며 자유문자에는 링크를 허용하지 않는다", () => {
  assert.equal(publicLabel("  dalgung.\u200bcom  \t 지점  "), "dalgung.com 지점");
  assert.equal(publicLabel("심다 info@simda.kr"), "심다 [이메일 가림]");
  assert.equal(publicLabel("농협 301-1234-5678-90"), "가림");
  assert.equal(publicLabel("정산 패스워드 2580"), "가림");
  assert.equal(publicLabel("🌱".repeat(201)), "🌱".repeat(200));
  for (const memo of ["//evil.example/x", "패스워드 2580", "문의 dalgung.com"]) assert.equal(publicText(memo), "가림");
});
test("동명 거래처 페이지와 커서·현장 이름 검색·채널 가림을 같은 조회 경로에서 검사한다", async () => {
  const rows = Array.from(
    { length: 22 },
    (_, i) => ({
      id: randomUUID(),
      name: "simda.kr",
      status: "진행중",
      categories: ["기타"],
      billingMethod: null,
      monthlyFee: i,
      ...sensitive,
    }),
  );
  const store = {
    botClients: async (q: string, p: any) => {
      assert.equal(q, "정원");
      return { items: rows.slice(p.offset, p.offset + p.limit), hasMore: p.offset + p.limit < rows.length };
    },
    botSites: async (name: string, customer: string | undefined) => {
      assert.equal(name, "강남");
      assert.equal(customer, undefined);
      return {
        hasMore: false,
        items: [{
          id,
          clientId: id2,
          clientName: "simda.kr",
          name: "garden.kr",
          visitCycle: "월 1회",
          careNotes: "비밀번호:1234",
          preContact: "a@b.co",
          ...sensitive,
        }],
      };
    },
    botChannels: async () => ({
      hasMore: false,
      items: [{
        id,
        site: "dalgung.com",
        settlementBank: "농협은행",
        settlementAccountAlias: "dalgung.com 정산",
        purpose: null,
        platform: null,
        pg: [],
        paymentMethods: null,
        fee: "a@b.co",
        settlementCycle: "매월",
        refundMethod: "123456789012",
        ...sensitive,
      }],
    }),
  };
  const first = data(await run(store, "find_customers", { name: "정원" }));
  assert.equal(first.items.length, 20);
  assert.equal(first.items[0].name, "simda.kr");
  assert.ok(first.hasMore);
  const second = data(await run(store, "find_customers", { name: "정원", cursor: first.nextCursor }));
  assert.equal(second.items.length, 2);
  assert.equal(second.nextCursor, null);
  assert.notEqual(first.items[0].id, second.items[0].id);
  for (
    const args of [
      { name: "다름", cursor: first.nextCursor },
      { name: "정원", cursor: "0." + first.nextCursor.split(".")[1] },
      { name: "정원", limit: 21 },
      { name: "정원", role: "owner" },
    ]
  ) {
    await assert.rejects(run(store, "find_customers", args));
  }
  await assert.rejects(
    run(store, "find_customers", { name: "정원", cursor: first.nextCursor }, { ...staff, staffId: id2 }),
  );
  await assert.rejects(run(store, "find_sites", {}));
  const site = data(await run(store, "find_sites", { name: "강남" })).items[0];
  assert.equal(site.preContact, "[이메일 가림]");
  assert.equal(site.careNotes, "가림");
  assert.equal(site.clientName, "simda.kr");
  assert.equal(site.name, "garden.kr");
  const channel = data(await run(store, "find_channels")).items[0];
  assert.equal(channel.site, "dalgung.com");
  assert.equal(channel.settlementBank, "농협은행");
  assert.equal(channel.settlementAccountAlias, "dalgung.com 정산");
  assert.equal(channel.fee, "[이메일 가림]");
  assert.equal(channel.refundMethod, "가림");
  const withBank = (bank: string | null, alias: string | null) => ({
    botChannels: async () => ({
      items: [{ ...channel, settlementBank: bank, settlementAccountAlias: alias }], hasMore: false,
    }),
  });
  const empty = data(await run(withBank(null, null), "find_channels")).items[0];
  assert.equal(empty.settlementBank, null);
  assert.equal(empty.settlementAccountAlias, null);
  const protectedAlias = data(await run(withBank("농협은행", "농협 301-1234-5678-90"), "find_channels")).items[0];
  assert.equal(protectedAlias.settlementAccountAlias, "가림");
  await assert.rejects(run(withBank("등록되지 않은 은행", null), "find_channels"));
});
test("청구 원문 제외·이름 미확인 보존·바이트 기준 페이지 절단과 단일 행 제한", async () => {
  const row = {
    id,
    contentVersion: 1,
    billNo: "가-24",
    customerNames: [null, "조경"],
    itemName: "담당자 a@b.co",
    writtenOn: day,
    taxType: "TAX_FREE",
    supplyAmount: 12,
    taxAmount: 0,
    totalAmount: 12,
    status: "발행 완료",
    workflowStatus: "issued",
    lastApprovalState: null,
    hasApprovalNumber: true,
    lineItems: [{ name: "PRIVATE", supplyAmount: 12 }],
    ...sensitive,
  };
  let names = 2;
  const store = {
    botBills: async (q: any, _s: unknown, offset: number) => {
      assert.deepEqual([q.from, q.to], [day, "2026-07-31"]);
      const items = Array.from(
        { length: 20 - offset },
        () => ({ ...row, customerNames: names === 2 ? row.customerNames : Array(names).fill("초".repeat(200)) }),
      );
      return { items, hasMore: false };
    },
  };
  const first = data(await run(store, "find_bills"));
  assert.equal(first.items[0].itemName, "담당자 [이메일 가림]");
  assert.equal(first.items[0].hasApprovalNumber, true);
  assert.equal(first.items[0].customerNames[0], null);
  names = 10;
  const next = data(await run(store, "find_bills"));
  assert.ok(next.items.length > 0 && next.items.length < 20 && next.hasMore && next.nextCursor);
  names = 180;
  await assert.rejects(run(store, "find_bills"));
  await assert.rejects(run(store, "find_bills", { from: "2025-01-01", to: "2026-06-01" }));
  await assert.rejects(run(store, "find_bills", { from: "2026-02-31" }));
});
test("공급월·예전 미수·거래처 미연결·확인된 0원과 필터 전체 합계를 보존한다", async () => {
  const base = {
    id,
    clientName: "보관 거래처",
    clientId: id2,
    supplyMonth: day,
    billNo: null,
    total: 100,
    remaining: 42,
    ...sensitive,
  };
  const report = {
    month: "2026-07",
    startOn: day,
    lastTradedOn: null,
    total: 42,
    included: 1,
    historical: 1,
    unknown: 1,
    unissued: 1,
    cancelled: 0,
    review: 0,
    clients: [{ id: id2, name: "보관 거래처", total: 42, count: 1, ...sensitive }],
    bills: [{ ...base, category: "included" }, { ...base, id: id2, category: "historical" }, {
      ...base,
      id: randomUUID(),
      clientId: null,
      category: "unknown",
    }],
  };
  const store = {
    payments: {
      finance: async (month: string) => {
        assert.equal(month, "2026-07");
        return report;
      },
    },
  };
  assert.equal(data(await run(store, "find_receivables")).items[0].name, "보관 거래처");
  const all = data(await run(store, "find_receivable_bills"));
  assert.deepEqual(all.items.map((b: any) => b.remaining), [42, null, null]);
  assert.equal(all.items[0].supplyMonth, "2026-07");
  const only = data(await run(store, "find_receivable_bills", { billId: id2 }));
  assert.equal(only.total, 42);
  assert.equal(only.items.length, 1);
});
test("입금은 대표도 입금 전용·오늘 KST, 자료 없음과 실제 0원·예치금 실패를 구별한다", async () => {
  let hasStatement = false;
  const store = {
    payments: {
      deposits: async (role: string, q: any) => {
        assert.equal(role, "member");
        assert.equal(q.direction, "in");
        assert.equal(q.includeBalance, false);
        assert.equal(q.to, day);
        return {
          items: hasStatement
            ? [{
              id,
              tradedOn: day,
              tradedTime: "09:31:00",
              amount: 10,
              remaining: 0,
              state: "수동 연결",
              partyLabel: "simda.kr 문의 a@b.co",
              ...sensitive,
            }]
            : [],
          lastTradedOn: day,
          count: hasStatement ? 1 : 0,
          total: hasStatement ? 10 : 0,
          hasStatement,
          hasMore: false,
        };
      },
      today: async (d: string) => ({
        dayKst: d,
        month: d.slice(0, 7),
        hasStatement,
        lastTradedOn: day,
        depositCount: hasStatement ? 0 : null,
        depositTotal: hasStatement ? 0 : null,
        needsCheckDepositCount: hasStatement ? 0 : null,
        receivableTotal: null,
        included: 0,
        historical: 1,
        unknown: 1,
        ...sensitive,
      }),
    },
    payple: {
      summary: async () => ({
        status: "조회 실패",
        success: null,
        last: { checkedAt: date.toISOString() },
        pending: false,
        review: null,
        stale: false,
      }),
    },
  };
  assert.equal(data(await run(store, "find_deposits")).count, null);
  assert.equal(data(await run(store, "get_today_summary")).depositTotal, null);
  hasStatement = true;
  const income = data(await run(store, "find_deposits"));
  assert.equal(income.items[0].partyLabel, "simda.kr 문의 [이메일 가림]");
  assert.equal(data(await run(store, "get_today_summary")).depositCount, 0);
  await assert.rejects(run(store, "find_deposits", { direction: "out" }));
  await assert.rejects(run(store, "find_deposits", { includeBalance: true }));
  assert.equal(data(await run(store, "get_payple_balance")).balanceWon, null);
  await assert.rejects(run(store, "get_payple_balance", {}, { ...staff, role: "member" }));
});
