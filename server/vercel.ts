// Vercel 함수 진입점.
import type { IncomingMessage, ServerResponse } from "node:http";

async function start() {
  const { app, setupApp } = await import("./app");
  await setupApp();
  return app;
}

let ready: ReturnType<typeof start> | undefined;
export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const app = await (ready ??= start().catch((error) => {
    ready = undefined;
    throw error;
  }));
  app(req as any, res as any);
}
