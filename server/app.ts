import { type Server } from "node:http";
import path from "node:path";
import { inspect } from "node:util";
import { ZodError } from "zod";

// ponytail: Node 25 의 console.error 가 ZodError 를 출력하다 예외를 던져 서버가 죽는다(라우트 38곳이 그렇게 로그를 찍음).
// 출력 형식을 여기 한 곳에서 지정한다. Node·zod 가 고쳐지면 삭제
(ZodError.prototype as any)[inspect.custom] = function (this: ZodError) {
  return `ZodError: ${this.message}`;
};

import express, {
  type Express,
  type Request,
  Response,
  NextFunction,
} from "express";

import { registerRoutes } from "./routes";
import { registerTaxInvoiceRoutes } from "./erp/routes";
import { db } from "./db";
import { DrizzleErpStore } from "./erp/store";
import { createErpRouter, workspaceError } from "./erp/workspace-routes";

const isErpPath = (path: string) => /^\/api\/erp(?:\/|$)/i.test(path);

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  console.log(`${formattedTime} [${source}] ${message}`);
}

export const app = express();
const erpStore = new DrizzleErpStore(db);
registerTaxInvoiceRoutes(app, undefined, process.env, () => erpStore.billing.sync());

declare module 'http' {
  interface IncomingMessage {
    rawBody: unknown
  }
}
app.use(express.json({
  limit: "50mb",
  verify: (req, _res, buf) => {
    if (!isErpPath(req.url ?? "")) req.rawBody = buf;
  }
}));
app.use(express.urlencoded({ limit: "50mb", extended: true }));

app.use((req, res, next) => {
  // ERP responses can carry one-time passwords and financial/contact data.
  if (isErpPath(req.path)) return next();
  const start = Date.now();
  const path = req.path;
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    capturedJsonResponse = bodyJson;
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
});

// 라우트와 에러 처리까지 붙인 앱. Vercel 함수(server/vercel.ts)와 로컬 서버가 같이 쓴다
export async function setupApp(): Promise<Server> {
  const server = await registerRoutes(app);
  app.use("/api/erp", createErpRouter(erpStore));
  // Also handles malformed JSON rejected before the workspace router.
  app.use("/api/erp", workspaceError);

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message = err.message || "Internal Server Error";

    console.error(err);
    res.status(status).json({ message });
  });

  return server;
}

export default async function runApp(
  setup: (app: Express, server: Server) => Promise<void>,
) {
  const server = await setupApp();

  // Serve static files from public directory
  app.use(express.static(path.resolve(import.meta.dirname, "..", "public")));

  // importantly run the final setup after setting up all the other routes so
  // the catch-all route doesn't interfere with the other routes
  await setup(app, server);

  // ALWAYS serve the app on the port specified in the environment variable PORT
  // Other ports are firewalled. Default to 5000 if not specified.
  // this serves both the API and the client.
  // It is the only port that is not firewalled.
  const port = parseInt(process.env.PORT || '5000', 10);
  server.listen({
    port,
    host: "127.0.0.1",
  }, () => {
    log(`serving on port ${port}`);
  });
}
