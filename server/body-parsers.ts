import express, { type Express } from "express";

export const isErpPath = (path: string) => /^\/api\/erp(?:\/|$)/i.test(path);
export const isMcpPath = (path:string) => /^\/api\/(?:mcp|oauth)(?:[/?]|$)/i.test(path);
declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}
export function installBodyParsers(app: Express) {
  app.post(/^\/api\/erp\/(visits|assets|service-requests)\/[a-f0-9-]+\/photos\/?$/i,express.json({limit:"1450kb"}));
  app.use(["/api/mcp","/api/oauth","/api/erp/claude-confirm"], express.json({limit:"32kb"}), express.urlencoded({extended:false,limit:"32kb",parameterLimit:20}));
  app.post(
    /^\/api\/erp\/(?:bot\/)?bank(?:\/|$)/i,
    (req, res, next) => {
      if (req.is("application/json")) return next();
      res.status(415).json({ message: "은행 자료는 JSON 형식으로 보내 주세요." });
    },
    express.json({ limit: "3.5mb" })
  );
  app.use(
    express.json({
      limit: "50mb",
      verify: (req, _res, buf) => {
        if (!isErpPath(req.url ?? "") && !isMcpPath(req.url ?? "")) req.rawBody = buf;
      },
    })
  );
  app.use(express.urlencoded({ limit: "50mb", extended: true }));
}
