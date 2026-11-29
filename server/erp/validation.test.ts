import test from "node:test";
import assert from "node:assert/strict";
import { channelInput, clientInput, containsAccountNumber, isBusinessNumber, loginName, passwordInput, safeNote, siteInput, staffNameInput } from "../../shared/erp-validation";

const clientId = "00000000-0000-4000-8000-000000000001";

test("결제사는 중복을 제거한 배열로 저장하고 결제 없음은 단독으로만 허용한다", () => {
  const patch = channelInput.partial();
  assert.deepEqual(patch.parse({ pg: ["페이플", "Dodo Payments", "페이플"] }).pg, ["페이플", "Dodo Payments"]);
  assert.deepEqual(patch.parse({ pg: ["결제 없음"] }).pg, ["결제 없음"]);
  assert.deepEqual(patch.parse({ pg: [] }).pg, []);
  assert.deepEqual(patch.parse({}), {});
  for (const pg of [null, "페이플", ["미등록"], ["결제 없음", "Dodo Payments"]]) {
    assert.equal(patch.safeParse({ pg }).success, false);
    assert.equal(channelInput.safeParse({ site: "운세서비스", pg }).success, false);
  }
});

test("계좌 별칭·메모는 공백, 붙임표, 전각 숫자를 섞은 계좌번호도 거절한다", () => {
  for (const value of ["주계좌 123 45-67890", "１２３－４５６７－８９０１", "1234\n56–7890원"]) {
    assert.equal(containsAccountNumber(value), true);
    assert.equal(safeNote.safeParse(value).success, false);
    assert.equal(channelInput.safeParse({ site: "상점", settlementAccountAlias: value }).success, false);
    assert.equal(clientInput.partial().safeParse({ memo: value }).success, false);
    for (const key of ["careNotes", "accessNotes", "preContact"]) {
      assert.equal(siteInput.safeParse({ clientId, [key]: value }).success, false);
    }
  }
  assert.equal(safeNote.safeParse("주거래 (끝 1234)").success, true);
  assert.equal(safeNote.safeParse("password: example").success, false);
});

test("사업자번호는 검증 숫자를 검사하고 숫자 10자리로 저장한다", () => {
  const valid = "220-81-62517";
  assert.equal(isBusinessNumber(valid), true);
  assert.equal(clientInput.parse({ name: "  테스트  ", businessNumber: valid }).businessNumber, "2208162517");
  for (const invalid of ["220-81-62516", "ABC-81-62517", "0000000000", "123"]) {
    assert.equal(clientInput.safeParse({ name: "검증", businessNumber: invalid }).success, false);
  }
});

test("업무 메모에서는 그룹이 완성된 전화번호와 날짜를 먼저 분리하고 나머지 숫자를 검사한다", () => {
  const allowed = ["2026-11-29 10시 방문", "2026.11.29 10시 방문", "2026/11/29 10시 방문",
    "김과장 010-1234-5678 문자", "02-1234-5678", "031 123 4567", "０１０－１２３４－５６７８"];
  for (const value of allowed) assert.equal(safeNote.safeParse(value).success, true, value);
  for (const value of ["123-456-789012", "입금 1234567890123", "연락 010-1234-5678 입금 123-456-789012",
    "접수 2026-11-29/계좌 12345 67890", "1010-1234-5678", "123-010-1234-5678", "010-1234-5678-9012",
    "123 - 010-1234-5678", "010-1234-5678 — 9012"]) {
    assert.equal(safeNote.safeParse(value).success, false, value);
  }
  for (const alias of ["010-1234-5678", "02-1234-5678", "02-123-4567", "010.1234.5678", "2026-11-29 10"]) {
    assert.equal(channelInput.partial().safeParse({ settlementAccountAlias: alias }).success, false, alias);
  }
});

test("거래처·현장·채널의 자유 입력 칸에 같은 계좌번호 검사를 쓰고, 별도의 형식이 있는 칸은 보존한다", () => {
  const fields = [
    [clientInput.partial(), ["name", "payerNames", "legalName", "representative", "businessType", "businessItem", "contactPerson", "address", "memo"]],
    [siteInput.partial(), ["name", "address", "preContact", "accessNotes", "careNotes", "contactPerson"]],
    [channelInput.partial(), ["site", "paymentMethods", "fee", "settlementCycle", "refundMethod", "pgSupport", "memo"]],
  ] as const;
  for (const [schema, keys] of fields) for (const key of keys) {
    assert.equal(schema.safeParse({ [key]: "입금 123-456-789012" }).success, false, key);
    assert.equal(schema.safeParse({ [key]: "김과장 010-1234-5678, 2026-11-29 10시" }).success, true, key);
  }
  assert.equal(staffNameInput.safeParse("담당 123456789012").success, false);
  assert.equal(clientInput.partial().safeParse({
    phone: "01012345678", businessNumber: "2208162517", email: "123456789012@example.invalid",
    invoiceEmail: "123456789012@example.invalid", ownerStaffId: clientId, monthlyFee: 2000000000,
  }).success, true);
  assert.equal(siteInput.partial().safeParse({ clientId, phone: "01012345678" }).success, true);
  const url = "https://123456789012.example.invalid/123456789012";
  assert.equal(channelInput.partial().safeParse({ url, siteAdminUrl: url, pgAdminUrl: url }).success, true);
});

test("금액 미입력·0원, 빈 메일과 유효한 연락처를 구분한다", () => {
  assert.equal(clientInput.parse({ name: "테스트" }).monthlyFee, undefined);
  assert.equal(clientInput.parse({ name: "테스트", monthlyFee: 0 }).monthlyFee, 0);
  assert.equal(clientInput.parse({ name: "테스트", monthlyFee: null }).monthlyFee, null);
  assert.equal(clientInput.parse({ name: "테스트", invoiceEmail: "" }).invoiceEmail, null);
  assert.equal(clientInput.parse({ name: "테스트", phone: "010-0000-0000" }).phone, "010-0000-0000");
  for (const invalid of [-1, 2.5, "100", 2147483648]) {
    assert.equal(clientInput.safeParse({ name: "테스트", monthlyFee: invalid }).success, false);
  }
  assert.equal(clientInput.safeParse({ name: "테스트", email: "메일" }).success, false);
});

test("생성·부분 수정은 허용된 칸과 선택지만 받고 저장소 전용 필드는 거부한다", () => {
  for (const systemField of ["sourceId", "createdAt", "archivedAt", "id", "passwordHash"]) {
    assert.equal(clientInput.partial().safeParse({ [systemField]: "입력" }).success, false);
  }
  assert.equal(clientInput.safeParse({ name: " " }).success, false);
  assert.equal(clientInput.partial().safeParse({ name: " " }).success, false);
  assert.equal(clientInput.partial().safeParse({ status: "보관" }).success, false);
  assert.equal(siteInput.safeParse({ name: "본점" }).success, false);
  assert.equal(channelInput.safeParse({ purpose: "쇼핑몰" }).success, false);
  assert.equal(channelInput.partial().safeParse({ settlementBank: "확인중" }).success, false);
});

test("관리자 링크는 http(s) 웹 주소만 허용하고 자격 증명이 있으면 거부한다", () => {
  for (const value of ["javascript:void(0)", "file:///admin", "https://user:pass@example.invalid", "/admin",
    "https://example.invalid/?password=fixture", "https://example.invalid/?비밀번호=fixture"]) {
    assert.equal(channelInput.partial().safeParse({ pgAdminUrl: value }).success, false);
  }
  assert.equal(channelInput.parse({ site: "테스트", pgAdminUrl: "https://example.invalid/admin" }).pgAdminUrl, "https://example.invalid/admin");
});

test("직원 로그인 아이디와 비밀번호 길이를 검사하며 비밀번호 공백을 보존한다", () => {
  assert.equal(loginName.safeParse("owner_01").success, true);
  for (const invalid of ["a", "My.Name", "대표", "a@b"]) assert.equal(loginName.safeParse(invalid).success, false);
  assert.equal(passwordInput.safeParse("123456789").success, false);
  assert.equal(passwordInput.parse(" hello world "), " hello world ");
});
