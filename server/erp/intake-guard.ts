import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";
import { insertB2bProposalSchema, insertBookingSchema } from "../../shared/schema";
import { loginIp } from "./auth";
import { intakeError } from "./intake-log";

export function intakeGuard(allow: (ip: string) => Promise<boolean>): RequestHandler {
  return async (req, res, next) => {
    const website = req.body?.companyWebsite;
    if (website != null && (typeof website !== "string" || website.trim())) {
      const booking = req.path === "/api/bookings";
      const parsed = (booking ? insertBookingSchema : insertB2bProposalSchema).safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: booking ? "Invalid booking data" : "Invalid proposal data" });
        return;
      }
      res.json({
        ...(booking ? { aiRecommendation: null } : { businessField: null, attachmentUrl: null }),
        ...parsed.data,
        id: randomUUID(),
        status: "pending",
        createdAt: new Date(),
      });
      return;
    }
    try {
      if (!await allow(loginIp(req.ip) ?? "unknown")) {
        res.set("Retry-After", "60").status(429).json({ error: "잠시 후 다시 접수해 주세요." });
        return;
      }
    } catch (error) {
      console.warn("[홈페이지 접수 제한]", intakeError(error));
      res.status(503).json({ error: "잠시 후 다시 접수해 주세요." });
      return;
    }
    next();
  };
}
