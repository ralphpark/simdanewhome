import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { confirmationWarning, type ConfirmDetail, type WriteTool } from "../../../shared/erp-mcp-confirm";
import { cleanErpJsonText, publicLabel, publicText } from "../../../shared/erp-validation";
import { conflict } from "../billing-domain";
import { ErpStoreError } from "../error";
import type { ErpStore } from "../store";
import { toolResult } from "../tool-reads";
import { type Authority, crmScope, issuer, requestScope } from "./oauth";
import { writeScope, prepareCommand, type WriteCommand } from "./write-input";
import type { Review, TicketActor } from "./write-store";

type Ticket = { user: TicketActor; command: WriteCommand; version: string; until: number };
const hmac = (secret: string, purpose: string, value: string) =>
  createHmac("sha256", secret).update(purpose + "\0" + value).digest();
const linkId = (ticket: string) => createHash("sha256").update(ticket).digest("base64url");
function seal(secret: string, data: Ticket) {
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", hmac(secret, "mcp-confirm", "key"), iv);
  const body = Buffer.concat([cipher.update(deflateRawSync(JSON.stringify(data))), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}
function open(secret: string, id: string, token: string): Ticket {
  if (linkId(token) !== id) throw conflict("확정 링크를 다시 열어 주세요.");
  try {
    const bytes = Buffer.from(token, "base64url");
    const cipher = createDecipheriv("aes-256-gcm", hmac(secret, "mcp-confirm", "key"), bytes.subarray(0, 12));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(
      inflateRawSync(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]), {
        maxOutputLength: 32768,
      }).toString(),
    );
  } catch {
    throw conflict("확정 링크가 올바르지 않습니다.");
  }
}
const versionOf = (secret: string, review: Review) =>
  hmac(secret, "mcp-preview-v2", JSON.stringify(review)).toString("hex");
function publicPreview(view: ConfirmDetail) {
  const bill = view.summary;
  return {
    warning: confirmationWarning,
    target: publicLabel(view.target),
    targetId: view.targetId,
    ...(view.quote && {quote:{...view.quote,lines:view.quote.lines.map(l=>({...l,name:publicText(l.name)}))}}),
    ...(view.dueOn && {dueOn:view.dueOn}),
    ...(view.source && {source:view.source,expectedWon:view.expectedWon}),
    ...(view.entity && { entity: view.entity }),
    ...(view.version && { version: view.version }),
    ...(view.billNo && { billNo: publicText(view.billNo) }),
    ...(view.tool === "request_bill_approval" && { approvalKind: "tax_invoice_issue" }),
    ...(view.note && { note: publicText(view.note) }),
    ...(view.title && { title: publicText(view.title) }),
    ...(view.site && { site: publicLabel(view.site) }),
    ...(view.approver && { approver: publicLabel(view.approver) }),
    ...(bill &&
      {
        taxType: bill.taxType,
        supplyAmount: bill.supplyAmount,
        taxAmount: bill.taxAmount,
        totalAmount: bill.totalAmount,
        supplyMonth: bill.supplyMonth,
        writtenOn: bill.writtenOn,
        items: bill.items?.map((i) => ({
          name: publicText(i.name),
          supplyAmount: i.supplyAmount,
          tax: i.tax,
        })),
        duplicateCount: view.duplicates?.length ?? 0,
      }),
  };
}
export async function writePreview(
  store: ErpStore,
  auth: Authority,
  tool: WriteTool,
  args: unknown,
  secret: string,
) {
  if (!auth.scopes.includes(requestScope) || (writeScope(tool) && !auth.scopes.includes(writeScope(tool)!))) throw new ErpStoreError(403, "작성 미리보기 동의가 필요합니다.");
  const command = prepareCommand(tool, args);
  if ("clarification" in command) {
    return toolResult({ preview: { warning: confirmationWarning, clarification: command.clarification } });
  }
  const user: TicketActor = { staffId: auth.staffId, connectionId: auth.connectionId, role: auth.role };
  const review = await store.withMcpWrite(async (unit) => {
    await unit.authorize(user,writeScope(command.tool));
    return unit.inspect(user, command);
  });
  const until = Date.now() + 300000;
  const ticket = seal(secret, { user, command, version: versionOf(secret, review), until });
  return toolResult({
    preview: publicPreview(cleanErpJsonText(review.detail)),
    expiresAt: new Date(until).toISOString(),
    confirmUrl: issuer + "/erp/confirm/" + linkId(ticket) + "#" + ticket,
  });
}
export async function reviewConfirmation(
  store: ErpStore,
  secret: string,
  id: string,
  token: string,
  staffId: string,
  sessionId: string,
  csrf?: string,
) {
  const ticket = open(secret, id, token), { user, command } = ticket;
  if (user.staffId !== staffId) throw new ErpStoreError(403, "미리보기를 만든 직원으로 로그인해 주세요.");
  const fresh = () => {
    if (Date.now() >= ticket.until) {
      throw new ErpStoreError(410, "5분이 지나 만료됐습니다. Claude에서 미리보기를 다시 만드세요.");
    }
  };
  fresh();
  const proof = hmac(secret, "mcp-confirm-session", JSON.stringify([sessionId, id]));
  if (csrf !== undefined) {
    const received = Buffer.from(csrf, "base64url");
    if (received.length !== proof.length || !timingSafeEqual(received, proof)) {
      throw new ErpStoreError(403, "이 세션에서 내용을 다시 확인해 주세요.");
    }
  }
  return store.withMcpWrite(async (unit) => {
    await unit.authorize(user,writeScope(command.tool));
    const hash = hmac(secret, "mcp-command", JSON.stringify(command)).toString("hex");
    if (await unit.alreadySaved(staffId, command.input.requestKey, hash)) {
      fresh();
      return { saved: true, already: true };
    }
    const review = await unit.inspect(user, command);
    if (versionOf(secret, review) !== ticket.version) {
      throw conflict("대상이나 금액이 변경되었습니다. Claude에서 새 미리보기를 만드세요.");
    }
    fresh();
    if (csrf === undefined) {
      return {
        detail: cleanErpJsonText(review.detail),
        expiresAt: new Date(ticket.until).toISOString(),
        csrf: proof.toString("base64url"),
      };
    }
    const resultId = await unit.save(user, command, review);
    await unit.finish(user, command, hash, resultId);
    await unit.authorize(user,writeScope(command.tool));
    fresh();
    return { saved: true };
  });
}
