import express, { type Express } from "express";

export const isErpPath = (path: string) => /^\/api\/erp(?:\/|$)/i.test(path);
declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}
export function installBodyParsers(app: Express) {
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
        if (!isErpPath(req.url ?? "")) req.rawBody = buf;
      },
    })
  );
  app.use(express.urlencoded({ limit: "50mb", extended: true }));
}
