import type {
  BillChoice,
  Deposit,
  FinanceReport,
  MatchState,
  PaymentLink,
  Proposal,
} from "../../shared/erp-payments";
import { ErpStoreError } from "./error";

export type BankFact = Omit<Deposit, "state" | "remaining"> & {
  memo: string | null;
  nonBillReason: string | null;
  autoBlocked: boolean;
  payerAliasId: string | null;
  image: boolean;
};
export type ClientFact = {
  id: string;
  name: string;
  legalName: string | null;
  payerNames: string | null;
  representative: string | null;
};
export type BillFact = Omit<BillChoice, "remaining" | "clientName"> & {
  sourceId: string | null;
  checkedAt: string | null;
};
export type MatchFacts = {
  banks: BankFact[];
  bills: BillFact[];
  clients: ClientFact[];
  links: PaymentLink[];
  ownerNames: string[];
  aliases: { id: string; clientId: string }[];
  partners: string[];
  feeLimitWon: number;
  autoEnabled: boolean;
};
export const eligibleStatuses = ["requested", "approved", "issuing", "issued"] as const;
export function addWon(a: number, b: number) {
  if (!Number.isSafeInteger(a + b)) throw new ErpStoreError(422, "금액 합계가 처리 범위를 넘었습니다.");
  return a + b;
}
export const sumWon = (values: number[]) => values.reduce(addWon, 0);
export function matchedAmount(links: PaymentLink[], fees: boolean) {
  return sumWon(links.filter((l) => !l.releasedAt).map((l) => addWon(l.amount, fees ? l.fee : 0)));
}
export function billChoice(b: BillFact, links: PaymentLink[], name: string | null): BillChoice {
  const { sourceId, checkedAt, ...fields } = b;
  return {
    ...fields,
    clientName: name,
    remaining: b.total === null ? null : b.total - matchedAmount(links, true),
  };
}
export function deposit(b: BankFact, history: PaymentLink[]): Deposit {
  const active = history.filter((l) => !l.releasedAt), remaining = b.amount - matchedAmount(active, false);
  const state: MatchState = b.nonBillReason
    ? "청구 아님"
    : remaining !== 0
    ? "확인 필요"
    : active.some((l) => l.method === "manual")
    ? "수동 연결"
    : "자동 연결";
  return {
    id: b.id,
    tradedOn: b.tradedOn,
    direction: b.direction,
    amount: b.amount,
    partyLabel: b.partyLabel,
    bankVersion: b.bankVersion,
    remaining,
    ...(b.nonBillReason === "payple_withdrawal" && {paypleWithdrawal:true}),
    state,
  };
}
const norm = (s: string | null) => (s ?? "").normalize("NFKC").toLocaleLowerCase("ko").trim();
const loose = (s: string | null) => norm(s).replace(/주식회사|\(주\)|\s/g, "");
const literal = (s: string | null) => (s ?? "").normalize("NFC").trim();
const names = (c: ClientFact) => (c.payerNames ?? "").split(",").map(literal).filter(Boolean);
function plausiblePayer(c: ClientFact, label: string) {
  return !!label &&
    [...names(c), c.name, c.legalName, c.representative].map(norm).filter(Boolean).some((n) =>
      n === label || loose(n) === loose(label) || (label.length === 10 && n.startsWith(label))
    );
}
const days = (a: string, b: string) => (Date.parse(a) - Date.parse(b)) / 86400000;
export function blockedPartner(b: Pick<BankFact, "partyLabel" | "memo">, partners: string[]) {
  const text = loose(b.partyLabel) + " " + loose(b.memo);
  if (/심다[A-Z0-9]{4}/i.test((b.partyLabel ?? "") + " " + (b.memo ?? ""))) return true;
  return ["페이플", "payple", "에스아이엠지오", ...partners].map(loose).filter(Boolean).some((p) =>
    text.includes(p)
  );
}
function hasNumber(memo: string | null, no: string | null) {
  if (!memo || !no) return false;
  // A longer reference (ERP-1234 or ERP-123-A) must never match ERP-123.
  const escaped = no.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp("(?<![\\p{L}\\p{N}_-])" + escaped + "(?![\\p{L}\\p{N}_-])", "u").test(memo);
}
function prefixBundle(open: BillChoice[], target: number): string[] | null {
  if (open.length < 2 || open.some((b) => !b.supplyMonth)) return null;
  const sorted = [...open].sort((a, b) =>
    a.supplyMonth!.localeCompare(b.supplyMonth!) || a.id.localeCompare(b.id)
  );
  let sum = 0, cut = 0;
  for (const b of sorted) {
    sum = addWon(sum, b.remaining!);
    cut++;
    if (sum >= target) break;
  }
  if (sum !== target || cut < 2 || sorted[cut - 1].supplyMonth === sorted[cut]?.supplyMonth) return null;
  if (new Set(sorted.slice(0, cut).map((b) => b.supplyMonth)).size < cut) return null;
  // Count distinct subsets up to two. If the search grows too large, ask the user to select bills.
  const ways = new Map<number, number>([[0, 1]]);
  for (const b of sorted) {
    for (const [v, count] of Array.from(ways)) {
      if (b.remaining! > target - v) continue;
      const n = v + b.remaining!;
      ways.set(n, Math.min(2, (ways.get(n) ?? 0) + count));
    }
    if (ways.size > 10000 || ways.get(target) === 2) return null;
  }
  return ways.get(target) === 1 ? sorted.slice(0, cut).map((b) => b.id) : null;
}
export function matchingRules(b: BankFact, f: MatchFacts, choices: BillChoice[]) {
  const label = norm(b.partyLabel), excluded = blockedPartner(b, f.partners);
  const exact = f.clients.filter((c) => label && names(c).includes(literal(b.partyLabel)));
  const plausible = f.clients.filter((c) => plausiblePayer(c, label));
  const matched = new Set(plausible.map((c) => c.id)), proposals: Proposal[] = [];
  const history = f.links.filter((l) => l.bankId === b.id), remaining = deposit(b, history).remaining;
  if (
    excluded || b.nonBillReason || !remaining || b.direction === "out" ||
    history.some((l) => !l.releasedAt && l.fee > 0)
  ) return { proposals, matched, excluded };
  const open = choices.filter((x) =>
    x.remaining !== null && x.remaining > 0 && eligibleStatuses.some((st) => st === x.status)
  );
  const paired = new Set(history.filter((l) => !l.releasedAt).map((l) => l.billId));
  const possible = open.filter((x) => matched.has(x.clientId ?? "") && !paired.has(x.id));
  const exactBills = possible.filter((x) => x.remaining === remaining);
  const rep = f.clients.some((c) => !!c.representative && loose(c.representative) === loose(label)) ||
    f.ownerNames.some((n) => loose(n) === loose(label));
  function evidence(bill: BillChoice): Proposal["autoEvidence"] {
    const client = exact[0];
    if (
      !client || exact.length !== 1 || plausible.length !== 1 || bill.clientId !== client.id ||
      exactBills.length !== 1 || rep || label.length === 10 ||
      b.image || b.autoBlocked || history.length || bill.status !== "issued" || !bill.writtenOn ||
      days(b.tradedOn, bill.writtenOn) < 0 || days(b.tradedOn, bill.writtenOn) > 30 ||
      f.links.some((l) => l.billId === bill.id) || bill.total !== b.amount
    ) return null;
    if (
      [client.name, client.legalName, ...names(client)].some((n) =>
        n && /주식회사|\(주\)/.test(norm(n)) && !/주식회사|\(주\)/.test(label) && loose(n) === loose(label)
      )
    ) return null;
    if (
      f.banks.some((x) =>
        x.id !== b.id && x.direction === "in" && x.amount === b.amount && !x.nonBillReason &&
        (plausiblePayer(client, norm(x.partyLabel)) || hasNumber(x.memo, bill.billNo)) &&
        days(x.tradedOn, bill.writtenOn!) >= 0 &&
        days(x.tradedOn, bill.writtenOn!) <= 30
      )
    ) return null;
    if (hasNumber(b.memo, bill.billNo)) return "bill_number";
    return b.payerAliasId && f.aliases.some((a) => a.id === b.payerAliasId && a.clientId === client.id)
      ? "verified_payer_alias"
      : null;
  }
  for (const bill of possible) {
    const d = bill.remaining! - remaining;
    const feeCandidate = d > 0 && d <= f.feeLimitWon ? d : 0;
    const autoEvidence = d === 0 ? evidence(bill) : null;
    const when = bill.writtenOn ? " · 작성일 대비 " + days(b.tradedOn, bill.writtenOn) + "일" : "";
    proposals.push({
      billIds: [bill.id],
      reason: (autoEvidence === "bill_number"
        ? "청구번호 일치"
        : autoEvidence
        ? "검증된 상대 계좌 별칭"
        : d === 0
        ? "입금자명·잔액 일치"
        : feeCandidate > 0
        ? "수수료 후보"
        : d > 0
        ? "부분 입금 후보"
        : "합산 배분 후보") + when,
      feeCandidate,
      autoEvidence,
    });
  }
  if (plausible.length === 1) {
    const group = prefixBundle(possible, remaining);
    if (group) {
      proposals.unshift({
        billIds: group,
        reason: "오래된 공급월부터 합계 일치",
        feeCandidate: 0,
        autoEvidence: null,
      });
    }
  }
  return { proposals, matched, excluded };
}
export function financeReport(
  bills: BillFact[],
  links: PaymentLink[],
  clients: Pick<ClientFact, "id" | "name">[],
  startOn: string | null,
  lastTradedOn: string | null,
  month: string,
): FinanceReport {
  const result: FinanceReport = {
    month,
    startOn,
    lastTradedOn,
    total: null,
    included: 0,
    historical: 0,
    unknown: 0,
    unissued: 0,
    cancelled: 0,
    review: 0,
    clients: [],
    bills: [],
  };
  const groups = new Map<string, FinanceReport["clients"][number]>(),
    byBill = new Map<string, PaymentLink[]>(),
    byClient = new Map(clients.map((c) => [c.id, c.name]));
  for (const l of links) {
    const group = byBill.get(l.billId) ?? [];
    group.push(l);
    byBill.set(l.billId, group);
  }
  for (const b of bills) {
    if (b.supplyMonth?.slice(0, 7) !== month) continue;
    if (b.status !== "issued") {
      if (b.status === "cancelled") result.cancelled++;
      else if (b.status === "review") result.review++;
      else result.unissued++;
      continue;
    }
    const choice = billChoice(b, byBill.get(b.id) ?? [], byClient.get(b.clientId ?? "") ?? null);
    const category = !b.clientId || b.total === null
      ? "unknown"
      : !startOn || (!b.checkedAt && (b.sourceId || !b.writtenOn || b.writtenOn < startOn))
      ? "historical"
      : "included";
    result[category]++;
    result.bills.push({ ...choice, category });
    if (category !== "included") continue;
    const group = groups.get(b.clientId!) ??
      { id: b.clientId!, name: choice.clientName ?? "거래처", total: 0, count: 0 };
    group.total = addWon(group.total, choice.remaining!);
    group.count++;
    groups.set(group.id, group);
    result.total = addWon(result.total ?? 0, choice.remaining!);
  }
  if (startOn && !result.included && !result.historical && !result.unknown) result.total = 0;
  result.clients = Array.from(groups.values()).sort((a, b) =>
    b.total - a.total || a.name.localeCompare(b.name, "ko")
  );
  return result;
}
