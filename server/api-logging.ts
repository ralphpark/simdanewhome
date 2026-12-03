import type { RequestHandler } from "express";
import { isErpPath, isMcpPath } from "./body-parsers";

export const apiLogger = (log: (line: string) => void): RequestHandler => (req, res, next) => {
  // ERP responses can carry one-time passwords and financial/contact data.
  if (isErpPath(req.path) || isMcpPath(req.path)) return next();
  const start = Date.now();
  const path = req.path;
  const intake = /^\/api\/(bookings|b2b-proposals)(?:\/|$)/i.test(path);
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    if (!intake) capturedJsonResponse = bodyJson;
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      let logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
      if (capturedJsonResponse) {
        logLine += ` :: ${JSON.stringify(capturedJsonResponse)}`;
      }

      if (logLine.length > 80) {
        logLine = logLine.slice(0, 79) + "…";
      }

      log(logLine);
    }
  });

  next();
};
