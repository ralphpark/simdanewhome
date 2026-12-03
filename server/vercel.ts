// Vercel 함수 진입점. PDF 번들 검사는 웹 앱이나 DB 초기화 없이 같은 렌더러를 호출한다.
import type { IncomingMessage, ServerResponse } from "node:http";
export { renderQuotePdf } from "./erp/quote-pdf";

async function start() {
  const { app, setupApp } = await import("./app");
  await setupApp();
  return app;
}

let ready: ReturnType<typeof start> | undefined;
export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const app = await (ready ??= start());
  app(req as any, res as any);
}
