import { randomUUID } from "node:crypto";
import { fixtureDatabase } from "./billing-fixture";
import { erpClients, erpOpportunities, erpStaff, signRequests } from "../../../shared/erp-schema";
import { quoteInput } from "../../../shared/erp-quotes";
import { SigningService } from "../sign-service";
import { QuoteService } from "../quotes";
import type { sendSignMail, SignMail } from "../sign-mail";
import { seoulDay } from "../billing-domain";
import { consentVersion, privacyVersion } from "../../../shared/erp-sign";

export async function signFixture(enabled = false, send?: typeof sendSignMail) {
  const f = fixtureDatabase(), owner = randomUUID(), member = randomUUID(), cid = randomUUID(), op = randomUUID();
  let time = new Date();
  const clock = () => time, quotes = new QuoteService(f.db, clock), messages: SignMail[] = [];
  const service = new SigningService(
    f.db,
    clock,
    () => ({ enabled, company: enabled ? "archive@example.invalid" : null, from: "sign@simda.kr" }),
    async (m) => {
      messages.push(m);
      return send ? send(m) : "accepted";
    },
  );
  f.rows(erpStaff).push({ id: owner, role: "owner", name: "대표", active: true, slackUserId: "U12345678" }, {
    id: member,
    role: "member",
    name: "직원",
    active: true,
  });
  f.rows(erpClients).push({ id: cid, name: "기관" });
  f.rows(erpOpportunities).push({
    id: op,
    clientId: cid,
    title: "문의",
    stage: "consult",
    version: 1,
    assignedTo: member,
  });
  const input = quoteInput.parse({
    opportunityId: op,
    clientId: cid,
    title: "정원 시공",
    industry: "정원·조경 설계",
    taxType: "TAXABLE",
    lines: [{ name: "화분", unit: "개", quantity: 2, unitSupply: 15000 }],
    serviceKind: "once",
    serviceTerms: { description: "정원 조성 및 화분 납품 · 납품 후 지급" },
    writtenOn: seoulDay(time),
    recipient: "customer@example.invalid",
  });
  const { id } = await quotes.create(member, input, randomUUID()), pdf = await quotes.document(id, 1, 1, member);
  const first = { revision: 1, expectedVersion: 1 };
  await quotes.freeze(id, member, first, pdf.hash);
  async function request(mode: "manual" | "smtp" = "manual", staff = member) {
    return (await service.request(id, staff, { ...first, requestKey: randomUUID(), mode })).id;
  }
  async function manual() {
    const approval = await request();
    await service.decision(approval, owner, "approve", { expectedVersion: 1 });
    const invite = f.rows(signRequests).find((v) => v.approvalId === approval)!.id;
    const { link } = await service.issue(invite, owner, "manual");
    return { approval, invite, token: link!.split("#")[1] };
  }
  const signer = {
    name: "이정원",
    capacity: "시설팀장",
    consent: true,
    consentVersion,
    privacyVersion,
    hash: pdf.hash,
    signature: { method: "typed", text: "이정원" },
  };
  return {
    ...f,
    input,
    service,
    quotes,
    member,
    owner,
    id,
    op,
    first,
    signer,
    request,
    manual,
    messages,
    time: (delta: number) => {
      time = new Date(+time + delta);
    },
  };
}
