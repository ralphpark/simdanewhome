import { z } from "zod";
import { transporter } from "../email";
import type { Purpose, SendSnapshot } from "../../shared/erp-sign";
export const mailbox = z.string().email().max(254).regex(/^[^\s,;<>"\\]+@[^\s,;<>"\\]+$/);
export function mailConfig() {
  const from = process.env.SMTP_FROM;
  return {
    enabled: !!(transporter && mailbox.safeParse(from).success && /@simda\.kr$/i.test(from!)),
    company: mailbox.safeParse(process.env.ERP_SIGN_ARCHIVE_EMAIL).data ?? null,
    from,
  };
}
export type SignMail = {
  purpose: Purpose;
  snapshot: SendSnapshot;
  messageId: string;
  link?: string;
  pdf?: Buffer;
  hash?: string;
};
export function mailContent(m: SignMail, from: string) {
  const s = m.snapshot, to = mailbox.parse(m.purpose === "signed_company" ? s.company : s.recipient);
  return {
    from: { name: "심다", address: from },
    to: { name: "", address: to },
    replyTo: { name: "", address: mailbox.parse(s.replyTo) },
    messageId: m.messageId,
    subject: "[심다] " + s.quoteNo + " " + s.revision + "판 " + (m.link ? "전자서명 요청" : "전자서명 완료본"),
    text: m.link
      ? "아래 링크에서 견적을 확인하고 서명해 주세요.\n" + m.link
      : "완료본을 첨부합니다.\n완료본 SHA-256 " + m.hash,
    ...(m.pdf &&
      {
        attachments: [{
          filename: s.quoteNo + "-v" + s.revision + "-signed.pdf",
          content: m.pdf,
          contentType: "application/pdf",
        }],
      }),
    disableFileAccess: true,
    disableUrlAccess: true,
  };
}
export async function sendSignMail(m: SignMail): Promise<"accepted" | "failed" | "review" | "off"> {
  const c = mailConfig();
  if (!c.enabled || !transporter) return "off";
  try {
    const result = await transporter.sendMail(mailContent(m, c.from!));
    return result.accepted?.length === 1 ? "accepted" : result.rejected?.length ? "failed" : "review";
  } catch (e) {
    return smtpFailure(e);
  }
}

export function smtpFailure(e: unknown): "failed" | "review" {
  const err = e as { code?: string; responseCode?: number };
  if (err.responseCode && err.responseCode >= 400 && err.responseCode < 500) return "review";
  return ["ENOAUTH", "EAUTH", "EENVELOPE", "EDNS"].includes(err.code ?? "") ||
      (err.responseCode ?? 0) >= 500
    ? "failed"
    : "review";
}
