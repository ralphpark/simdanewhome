import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { paymentNotice, prepareInvoiceInput } from "./invoice-draft";
import { createConfirmations } from "./confirmations";
import { createBotWriteApi } from "./erp-tools";
import { loadChannelRoles, roles } from "./roles";
import { answerQuestion } from "./assistant";

const example =
  "오늘 입금된 금액 중에 36000원짜리 세금계산서 발행해줘. 발행 내용은 정원작업 1건, 정원 부자재 (돌, 나무 등) 1건 각 18000원씩이야.";
const items = [{ name: "정원작업", amount: 18000 }, { name: "정원 부자재 (돌, 나무 등)", amount: 18000 }];
test("세금계산서 채널 설정은 유효하며 결정 도구 없이 네 도구만 제공한다", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "erp-invoices-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "channel-roles.json");
  await writeFile(path, JSON.stringify({ C0CMV1KV4RY: { role: "invoices", autoReply: false } }));
  assert.deepEqual((await loadChannelRoles(path)).get("C0CMV1KV4RY"), { role: "invoices", autoReply: false });
  assert.equal(roles.invoices.displayName, "세금계산서 담당");
  assert.deepEqual(roles.invoices.tools, [
    "find_bills",
    "find_customers",
    "create_bill_draft",
    "request_bill_approval",
  ]);
});
test(example, async () => {
  const user = "U12345678";
  const api = createBotWriteApi(async (url) => {
    assert.match(String(url), /staff\/by-slack/);
    return Response.json({ name: "담당", role: "member" });
  }, { baseUrl: "https://erp.invalid", token: "fixture" });
  const chat = createConfirmations(
    {
      postMessage: () => assert.fail("불명확한 제안에 등록 버튼"),
      postEphemeral: () => {},
      update: () => {},
    } as never,
    api,
  );
  const reply = await answerQuestion(
    [],
    example,
    async (model) => {
      assert.match(String(model.system), /사업자번호·계산서 이메일/);
      return {
        route: "primary",
        reply: {
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "draft",
              name: "create_bill_draft",
              input: { items, requestApproval: true },
            } as never,
          ],
        },
      };
    },
    () => assert.fail(),
    "invoices",
    (tool) => chat.propose(user, { channel: "C0CMV1KV4RY" }, tool, new Map()),
  );
  for (
    const text of [
      paymentNotice,
      "받는 거래처",
      "과세와 면세",
      "국내산 수목",
      "세무사 확인",
      "공급가액 36,000원 · 세액 3,600원 · 합계 39,600원",
      "공급가액 32,728원 · 세액 3,272원 · 합계 36,000원",
    ]
  ) assert.ok(reply.includes(text), text);
  assert.equal(
    await answerQuestion([], "오늘 입금 내역 알려 줘", () => assert.fail(), () => assert.fail(), "invoices"),
    paymentNotice,
  );
});
for (const role of ["ceo", "payments", "invoices"] as const) {
  test(`${roles[role].displayName}의 청구 도구는 금액 기준이 없으면 두 해석을 묻고 등록 버튼을 보내지 않는다`, async () => {
    const api = createBotWriteApi(async url => {
      assert.match(String(url), /staff\/by-slack/);
      return Response.json({ name: "직원", role: "member" });
    }, { baseUrl: "https://erp.invalid", token: "fixture" });
    const unexpectedPost = async () => assert.fail("금액 기준 확정 전에 메시지를 보내면 안 됩니다.");
    const chat = createConfirmations({ postMessage: unexpectedPost, postEphemeral: unexpectedPost, update: unexpectedPost }, api);
    const input = {
      customer: "정원", taxType: "TAXABLE", supplyMonth: "2026-11-01",
      ...(role === "payments" ? { itemName: "작업", supplyAmount: 18000 } : { items: [{ name: "작업", amount: 18000 }] }),
    };
    const reply = await answerQuestion([], "정원 작업비 18,000원으로 청구 초안을 써 주세요.", async () => ({
      route: "primary", reply: { stop_reason: "tool_use", content: [
        { type: "tool_use", id: "draft", name: "create_bill_draft", input } as never,
      ] },
    }), async tool => {
      assert.equal(tool.name, "find_channels");
      return { type: "tool_result", tool_use_id: tool.id, content: "[]" };
    }, role, tool => chat.propose("U12345678", { channel: "D12345678" }, tool, new Map()));
    assert.match(reply, /어느 금액을 뜻하나요/);
    assert.match(reply, /공급가액으로 입력 · 공급가액 18,000원 · 세액 1,800원 · 합계 19,800원/);
    assert.match(reply, /부가세 포함으로 입력 · 공급가액 16,364원 · 세액 1,636원 · 합계 18,000원/);
  });
}
test("면세도 금액 기준이 빠지면 같은 합계인 두 해석을 확인한다", () => {
  assert.throws(() => prepareInvoiceInput({
    customer: "정원", taxType: "TAX_FREE", supplyMonth: "2026-11-01", items: [{ name: "수목", amount: 18000 }],
  }, "2026-11-15"), /면세 기준[\s\S]*① 공급가액으로 입력 · 공급가액 18,000원 · 세액 해당 없음\(면세\) · 합계 18,000원[\s\S]*② 부가세 포함으로 입력 · 공급가액 18,000원 · 세액 해당 없음\(면세\) · 합계 18,000원/);
});
test("포함 금액은 줄별로 역산하고, 불가능한 원 단위·혼합 유형·오늘 작성일을 재확인한다", () => {
  const approved = {
    customer: "정원",
    items,
    taxType: "TAXABLE",
    supplyMonth: "2026-11-01",
    requestApproval: true,
    amountBasis: "inclusive",
  };
  const parse = (v: unknown) => prepareInvoiceInput(v, "2026-11-15");
  const p = parse(approved);
  assert.equal(p.requestApproval, true);
  assert.deepEqual(p.draft.lineItems, items.map((i) => ({ name: i.name, supplyAmount: 16364 })));
  assert.throws(() => parse({ ...approved, items: [{ name: "작업", amount: 5 }] }), /4원 \(-1원\).*6원 \(\+1원\)/);
  assert.throws(
    () =>
      parse({ ...approved, items: [{ ...items[0], taxType: "TAXABLE" }, { ...items[1], taxType: "TAX_FREE" }] }),
    /두 장/,
  );
  assert.throws(() => parse({ ...approved, requestedToday: true }), /2026-11-15.*2026-11-30/);
  assert.equal(parse({ ...approved, requestedToday: true, dateChoice: "today" }).draft.writtenOn, "2026-11-15");
});
test("금액 기준·거래처 확정 뒤 한 번의 등록 버튼으로 두 품목과 승인 요청을 함께 제출한다", async () => {
  const user = "U12345678",
    clientId = "00000000-0000-4000-8000-000000000001",
    staffId = "00000000-0000-4000-8000-000000000002";
  const writes: any[] = [], posts: any[] = [];
  const api = createBotWriteApi(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path.includes("by-slack/")) return Response.json({ name: "직원", role: "member" });
    if (path.endsWith("/customer")) return Response.json({ id: clientId });
    const body = JSON.parse(String(init?.body));
    if (path.endsWith("draft-preview")) {
      assert.equal(body.requestApproval, true);
      assert.deepEqual(body.lineItems.map((l: any) => l.supplyAmount), [16364, 16364]);
      return Response.json({
        staffId,
        fingerprint: "a".repeat(64),
        summary: {
          clientName: "정원",
          recipient: "invoices@example.invalid",
          itemName: items[0].name,
          items: body.lineItems.map((l: any) => ({ ...l, tax: 1636 })),
          supplyMonth: "2026-11-01",
          writtenOn: "2026-11-30",
          taxType: "TAXABLE",
          supplyAmount: 32728,
          taxAmount: 3272,
          totalAmount: 36000,
        },
        duplicates: [],
      });
    }
    assert.match(path, /bills\/create-and-request$/);
    writes.push(body);
    return Response.json({ success: true });
  }, { baseUrl: "https://erp.invalid", token: "fixture" });
  const c = createConfirmations({
    async postMessage(p) {
      posts.push(p);
      return { ok: true };
    },
    async update() {
      return { ok: true };
    },
    async postEphemeral() {
      return { ok: true };
    },
  }, api);
  await c.propose(
    user,
    { channel: "C0CMV1KV4RY" },
    {
      name: "create_bill_draft",
      input: {
        customer: "정원",
        items,
        amountBasis: "inclusive",
        taxType: "TAXABLE",
        targetGross: 36000,
        supplyMonth: "2026-11-01",
        requestApproval: true,
      },
    },
    new Map(),
  );
  assert.equal(posts.length, 1);
  assert.equal(writes.length, 0);
  const blocks = posts[0].blocks;
  assert.match(blocks[0].text.text, /등록하면 승인자에게 승인 요청이 갑니다/);
  assert.match(blocks[0].text.text, /정원작업.*16,364원[\s\S]*정원 부자재.*16,364원/);
  await c.interact({
    async ack() {},
    body: {
      type: "block_actions",
      user: { id: user },
      channel: { id: "C0CMV1KV4RY" },
      message: { ts: "1.2" },
      actions: [{ action_id: "erp_register", value: blocks.at(-1).elements[0].value }],
    },
  });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].expectedStaffId, staffId);
});
