import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { cleanErpText } from "../../shared/erp-validation";
import { ErpStoreError } from "./error";

export const drivePkce = true;
export const allowPickedFolder = true;
export const folderMime = "application/vnd.google-apps.folder";
export const fileId = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const drive = "https://www.googleapis.com/drive/v3/files";
const tokenUrl = "https://oauth2.googleapis.com/token";
const scope = "openid email https://www.googleapis.com/auth/drive.file";
const fields =
  "id,name,mimeType,parents,trashed,webViewLink,sha256Checksum,appProperties,capabilities(canAddChildren)";
export const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export function driveConfig(env: NodeJS.ProcessEnv = process.env) {
  const {
    GOOGLE_OAUTH_CLIENT_ID: client,
    GOOGLE_OAUTH_CLIENT_SECRET: secret,
    GOOGLE_PICKER_API_KEY: picker,
    GOOGLE_CLOUD_PROJECT_NUMBER: project,
    ERP_DRIVE_TOKEN_KEYS: raw,
  } = env;
  if (!client || !secret || !picker || !project || !/^\d+$/.test(project) || !raw) return null;
  const keys = new Map<number, Buffer>();
  for (const part of raw.split(",")) {
    const m = /^([1-9]\d{0,8}):([A-Za-z0-9+/]{43}=)$/.exec(part.trim());
    if (!m || keys.has(Number(m[1]))) return null;
    const key = Buffer.from(m[2], "base64");
    if (key.length !== 32 || key.toString("base64") !== m[2]) return null;
    keys.set(Number(m[1]), key);
  }
  return {
    client,
    secret,
    picker,
    project,
    keys,
    current: Array.from(keys.keys())[0],
    callback: (env.NODE_ENV === "development" ? "http://localhost:5000" : "https://simda.kr") +
      "/api/erp/drive/callback",
  };
}
export type DriveConfig = NonNullable<ReturnType<typeof driveConfig>>;
type Identity = { id: string; staffId: string; account: string };
type Secrets = { cipher: Buffer | null; iv: Buffer | null; tag: Buffer | null; keyVersion: number | null };
const aad = (v: Identity) => Buffer.from(JSON.stringify([v.id, v.staffId, v.account]));
export function encryptRefresh(cfg: DriveConfig, id: Identity, token: string) {
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", cfg.keys.get(cfg.current)!, iv);
  cipher.setAAD(aad(id));
  return {
    iv,
    cipher: Buffer.concat([cipher.update(token, "utf8"), cipher.final()]),
    tag: cipher.getAuthTag(),
    keyVersion: cfg.current,
  };
}
export function decryptRefresh(cfg: DriveConfig, row: Identity & Secrets) {
  try {
    const d = createDecipheriv("aes-256-gcm", cfg.keys.get(row.keyVersion!)!, row.iv!, { authTagLength: 16 });
    d.setAAD(aad(row));
    d.setAuthTag(row.tag!);
    return Buffer.concat([d.update(row.cipher!), d.final()]).toString("utf8");
  } catch {
    throw new DriveFault("credential");
  }
}
export type Fault =
  | "credential"
  | "folder"
  | "missing"
  | "transient"
  | "unknown"
  | "exists"
  | "verify"
  | "forbidden"
  | "quota";
export class DriveFault extends ErpStoreError {
  constructor(readonly kind: Fault) {
    super(
      kind === "forbidden"
        ? 403
        : kind === "missing"
        ? 404
        : kind === "transient" || kind === "unknown"
        ? 503
        : 409,
      {
        forbidden: "이 파일에 접근할 수 없습니다.",
        quota: "드라이브 용량 부족",
        credential: "드라이브 계정을 다시 연결해 주세요.",
        folder: "저장 폴더를 다시 선택해 주세요.",
        missing: "선택한 파일을 이 계정에서 확인할 수 없습니다.",
        transient: "Google 응답이 지연되고 있습니다.",
        exists: "드라이브 파일 ID를 대조해 주세요.",
        unknown: "Google 접수 결과를 확인할 수 없습니다.",
        verify: "드라이브 파일 확인이 필요합니다.",
      }[kind],
    );
  }
}
export const oauthVerifier = (cfg: DriveConfig, state: string, session: string) =>
  createHmac("sha256", cfg.secret).update(JSON.stringify([state, session])).digest("base64url");
export function authorization(cfg: DriveConfig, state: string, verifier: string) {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: cfg.client,
    redirect_uri: cfg.callback,
    response_type: "code",
    scope,
    state,
    access_type: "offline",
    prompt: "select_account consent",
    include_granted_scopes: "true",
    ...(drivePkce
      ? {
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
      }
      : {}),
  }).toString();
  return url.href;
}
const meta = z.object({
  id: fileId,
  name: z.string().max(2048),
  mimeType: z.string().max(255).regex(/^[A-Za-z0-9.+_-]+\/[A-Za-z0-9.+_-]+$/),
  trashed: z.boolean(),
  parents: z.array(fileId).optional(),
  webViewLink: z.string().max(4096).optional(),
  sha256Checksum: z.string().optional(),
  appProperties: z.record(z.string()).optional(),
  capabilities: z.object({ canAddChildren: z.boolean().optional() }).optional(),
});
export type Metadata = z.infer<typeof meta>;
function parsed<T>(schema: z.ZodType<T>, v: unknown): T {
  const parsed = schema.safeParse(v);
  if (!parsed.success) throw new DriveFault("verify");
  return parsed.data;
}
export function fileLink(m: Metadata) {
  let url: URL;
  try {
    url = new URL(m.webViewLink!);
  } catch {
    throw new DriveFault("verify");
  }
  if (
    m.trashed || m.mimeType === folderMime || m.mimeType === "application/vnd.google-apps.shortcut" ||
    url.protocol !== "https:" ||
    !["drive.google.com", "docs.google.com", "sheets.google.com", "slides.google.com", "forms.google.com"]
      .includes(url.hostname) ||
    url.username || url.password || url.port
  ) throw new DriveFault("verify");
  return {
    fileId: m.id,
    name: cleanErpText(m.name).trim() || "이름 없는 파일",
    mime: m.mimeType,
    url: url.href,
  };
}
export class DriveGoogle {
  constructor(private fetcher: typeof fetch = fetch) {}
  private async bytes(url: string, init: RequestInit = {}, limit = 64 * 1024) {
    try {
      const response = await this.fetcher(url, {
        ...init,
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(8000),
      });
      const reader = response.body?.getReader(), chunks: Buffer[] = [];
      let size = 0;
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > (response.ok ? limit : 65536)) {
            await reader.cancel();
            throw new DriveFault("verify");
          }
          chunks.push(Buffer.from(value));
        }
      }
      const body = Buffer.concat(chunks);
      if (!response.ok) {
        let error;
        try {
          error = JSON.parse(body.toString()).error;
        } catch {}
        if (response.status === 429 || response.status >= 500) throw new DriveFault("transient");
        if (error === "invalid_grant" || error === "admin_policy_enforced" || response.status === 401) {
          throw new DriveFault("credential");
        }
        if (response.status === 403) {
          const reason = error?.errors?.[0]?.reason;
          if (reason === "userRateLimitExceeded" || reason === "rateLimitExceeded") {
            throw new DriveFault("transient");
          }
          throw new DriveFault(reason === "storageQuotaExceeded" ? "quota" : "forbidden");
        }
        throw new DriveFault(
          response.status === 409 ? "exists" : response.status === 404 ? "missing" : "verify",
        );
      }
      return body;
    } catch (err) {
      throw err instanceof DriveFault ? err : new DriveFault("unknown");
    }
  }
  private async json(url: string, init: RequestInit) {
    const bytes = await this.bytes(url, init);
    try {
      return JSON.parse(bytes.toString());
    } catch {
      throw new DriveFault("verify");
    }
  }
  async tokens(cfg: DriveConfig, grant: Record<string, string>) {
    const data = await this.json(tokenUrl, {
      method: "POST",
      body: new URLSearchParams({ client_id: cfg.client, client_secret: cfg.secret, ...grant }),
    });
    if (typeof data?.scope === "string") {
      const granted = data.scope.split(/\s+/);
      const allowed = new Set([...scope.split(" "), "https://www.googleapis.com/auth/userinfo.email"]);
      if (
        !granted.includes("https://www.googleapis.com/auth/drive.file") ||
        granted.some((s: string) => !allowed.has(s))
      ) throw new DriveFault("credential");
    }
    return parsed(
      z.object({
        access_token: z.string().min(1).max(16384),
        refresh_token: z.string().min(1).max(16384).optional(),
        id_token: z.string().max(32768).optional(),
      }),
      data,
    );
  }
  async exchange(cfg: DriveConfig, code: string, verifier: string) {
    const data = await this.tokens(cfg, {
      grant_type: "authorization_code",
      code,
      redirect_uri: cfg.callback,
      ...(drivePkce ? { code_verifier: verifier } : {}),
    });
    // ID token comes directly from the fixed HTTPS token endpoint.
    try {
      const parts = data.id_token!.split(".");
      if (parts.length !== 3) throw Error();
      const identity = z.object({
        sub: z.string().min(1).max(255),
        email: z.string().email().max(254),
        iss: z.enum(["https://accounts.google.com", "accounts.google.com"]),
        aud: z.literal(cfg.client),
        exp: z.number().gt(Date.now() / 1000),
      }).parse(JSON.parse(Buffer.from(parts[1], "base64url").toString()));
      return { ...data, account: identity.sub, email: identity.email };
    } catch {
      throw new DriveFault("credential");
    }
  }
  async revoke(token: string) {
    await this.bytes("https://oauth2.googleapis.com/revoke", {
      method: "POST",
      body: new URLSearchParams({ token }),
    });
  }
  async metadata(token: string, id: string) {
    const m = parsed(
      meta,
      await this.json(
        drive + "/" + fileId.parse(id) + "?supportsAllDrives=true&fields=" + encodeURIComponent(fields),
        { headers: { Authorization: "Bearer " + token } },
      ),
    );
    if (m.id !== id) throw new DriveFault("verify");
    return m;
  }
  async folder(token: string, id: string) {
    let m: Metadata;
    try {
      m = await this.metadata(token, id);
    } catch (e) {
      if (e instanceof DriveFault && (e.kind === "missing" || e.kind === "forbidden")) {
        throw new DriveFault("folder");
      }
      throw e;
    }
    if (m.trashed || m.mimeType !== folderMime || !m.capabilities?.canAddChildren) {
      throw new DriveFault("folder");
    }
    return cleanErpText(m.name).trim();
  }
  async generate(token: string) {
    const data = await this.json(drive + "/generateIds?count=1&space=drive", {
      headers: { Authorization: "Bearer " + token },
    });
    return parsed(z.object({ ids: z.array(fileId).length(1) }), data).ids[0];
  }
  async makeRoot(token: string, id: string) {
    await this.json(drive + "?supportsAllDrives=true&fields=id", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ id, name: "심다 ERP", mimeType: folderMime }),
    });
  }
  async upload(
    token: string,
    id: string,
    parent: string,
    documentId: string,
    hash: string,
    name: string,
    pdf: Buffer,
  ) {
    const boundary = randomBytes(24).toString("hex");
    const metadata = {
      id,
      name,
      mimeType: "application/pdf",
      parents: [parent],
      appProperties: { erpDocument: documentId, sha256: hash },
    };
    const bytes = Buffer.concat([
      Buffer.from(
        "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" +
          JSON.stringify(metadata) + "\r\n--" + boundary + "\r\nContent-Type: application/pdf\r\n\r\n",
      ),
      pdf,
      Buffer.from("\r\n--" + boundary + "--\r\n"),
    ]);
    return parsed(
      meta,
      await this.json(
        "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=" +
          encodeURIComponent(fields),
        {
          method: "POST",
          headers: {
            Authorization: "Bearer " + token,
            "Content-Type": "multipart/related; boundary=" + boundary,
          },
          body: new Uint8Array(bytes),
        },
      ),
    );
  }
  async verify(token: string, m: Metadata, id: string, parent: string, documentId: string, hash: string) {
    if (
      m.id !== id || m.trashed || m.mimeType !== "application/pdf" || !m.parents?.includes(parent) ||
      m.appProperties?.erpDocument !== documentId || m.appProperties.sha256 !== hash
    ) throw new DriveFault("verify");
    const checksum = m.sha256Checksum ??
      digest(
        await this.bytes(drive + "/" + id + "?alt=media&supportsAllDrives=true", {
          headers: { Authorization: "Bearer " + token },
        }, 4 * 1024 * 1024),
      );
    if (checksum.toLowerCase() !== hash) throw new DriveFault("verify");
  }
}
