import { isIP } from "node:net";
import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Request, RequestHandler } from "express";
import type {} from "express-session";
import type { ErpStaff } from "../../shared/erp-schema";
import type { ErpStore } from "./store";

declare module "express-session" {
  interface SessionData {
    isAdmin?: boolean;
    erpStaffId?: string;
    erpAt?: number;
  }
}
declare global {
  namespace Express {
    interface Locals { erpStaff: ErpStaff }
  }
}

const derive = promisify(scrypt);
export async function hashPassword(password: string): Promise<string> {
  if (password.length < 10 || password.length > 256) throw new Error("비밀번호는 10~256자로 입력해 주세요.");
  const salt = randomBytes(16);
  const digest = await derive(password, salt, 64) as Buffer;
  return `scrypt:${salt.toString("hex")}:${digest.toString("hex")}`;
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  if (password.length > 256 || !/^scrypt:[a-f0-9]{32}:[a-f0-9]{128}$/.test(hash)) return false;
  const [, salt, expected] = hash.split(":");
  const digest = await derive(password, Buffer.from(salt, "hex"), 64) as Buffer;
  return timingSafeEqual(digest, Buffer.from(expected, "hex"));
}

export function matchesBotToken(header: string | undefined, expected: string | undefined): boolean {
  const token = header?.match(/^Bearer ([^\s]+)$/i)?.[1];
  if (!token || !expected) return false;
  const digest = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(digest(token), digest(expected));
}

export const temporarilyLocked = (until: string | null, now: Date) =>
  until !== null && new Date(until).getTime() > now.getTime();

export function failedLoginState(failures: number, until: string | null, now: Date) {
  // An expired lock starts a new five-attempt window. Attempts during a lock never extend it.
  if (temporarilyLocked(until, now)) return { failedLogins: failures, lockedUntil: until };
  const failedLogins = (until ? 0 : failures) + 1;
  return { failedLogins, lockedUntil: failedLogins >= 5 ? new Date(now.getTime() + 15 * 60_000).toISOString() : null };
}

export function requireErp(store: Pick<ErpStore, "getStaff">, loginRequired?: RequestHandler): RequestHandler {
  return async (req, res, next) => {
    try {
      const at = req.session?.erpAt;
      const age = typeof at === "number" ? Date.now() - at : NaN;
      const staff = req.session?.erpStaffId && age >= 0 && age < 12 * 60 * 60_000
        ? await store.getStaff(req.session.erpStaffId) : undefined;
      if (!staff?.active) {
        if (req.session) {
          delete req.session.erpStaffId;
          delete req.session.erpAt;
        }
        if (loginRequired) return void loginRequired(req, res, next);
        res.status(401).json({ message: "직원 로그인이 필요합니다." });
        return;
      }
      // A resumed edit belongs to the staff account that originally submitted it.
      const expectedStaff = req.get("X-ERP-Staff-Id");
      if (expectedStaff !== undefined && expectedStaff !== staff.id) {
        res.status(409).json({ message: "로그인한 직원이 변경되었습니다. 원래 계정으로 다시 로그인해 주세요." });
        return;
      }
      res.locals.erpStaff = staff;
      next();
    } catch (err) { next(err); }
  };
}
export const requireOwner: RequestHandler = (_req, res, next) => {
  if (res.locals.erpStaff.role === "owner") return next();
  res.status(403).json({ message: "대표만 이용할 수 있습니다." });
};

// The homepage and ERP share a cookie. Rotating it must keep the original ERP expiry.
export function regenerateForAdminLogin(req: Request, done: (error?: unknown) => void) {
  const { erpStaffId, erpAt } = req.session;
  req.session.regenerate(err => {
    if (err) return done(err);
    if (erpStaffId && typeof erpAt === "number") {
      req.session.erpStaffId = erpStaffId;
      req.session.erpAt = erpAt;
    }
    req.session.isAdmin = true;
    done();
  });
}

export function loginIp(value: string | undefined) {
  if (!value || !isIP(value)) return null;
  if (isIP(value) === 4) return value;
  const canonical = new URL("http://[" + value.split("%")[0] + "]").hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(canonical);
  if (!mapped) return canonical;
  const high = parseInt(mapped[1], 16);
  const low = parseInt(mapped[2], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}
