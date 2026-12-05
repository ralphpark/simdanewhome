import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";

export const issuer = "https://simda.kr";
export const resource = `${issuer}/api/mcp`;
export const metadataUrl = `${issuer}/.well-known/oauth-protected-resource/api/mcp`;
export const codeClient = process.env.ERP_MCP_CODE_CIMD_CLIENT_ID?.trim() ||
  "https://claude.ai/oauth/claude-code-client-metadata";
export const configuredClientIds = (
  value = process.env.ERP_MCP_CIMD_CLIENT_IDS ?? "",
) => [codeClient, ...value.split(",").map((id) => id.trim()).filter(Boolean)];
export const readScope = "erp:read";
export const paypleScope = "erp:payple:read";
export const requestScope = "erp:request";
export const crmScope = "erp:crm:read";
export const quoteScope="erp:quotes:read";
export const visitScope="erp:visits:read";
export const subscriptionScope="erp:subscriptions:read";
export const supported = [readScope, paypleScope, requestScope, crmScope,quoteScope,subscriptionScope,visitScope];
export const challenge = `Bearer resource_metadata="${metadataUrl}"`;
export const randomToken = () => randomBytes(32).toString("base64url");
export const digest = (value: string) => createHash("sha256").update(value).digest();
export const proof = (verifier: string) => digest(verifier).toString("base64url");
export const clientLabel = (id: string) => id === codeClient ? "Claude Code" : "claude.ai · Desktop";
export class OAuthError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}
export const invalid = () => new OAuthError(400, "invalid_request");
export function scopes(value?: string) {
  const requested = Array.from(new Set((value ?? readScope).split(" ")));
  if (!requested.includes(readScope) || requested.some((s) => !supported.includes(s))) {
    throw new OAuthError(400, "invalid_scope");
  }
  return requested;
}
const idUrl = z.string().url().max(1024);
const text = z.string().min(1).max(512);
export const authorization = z.object({
  response_type: z.literal("code"),
  client_id: idUrl,
  redirect_uri: idUrl,
  resource: z.string(),
  state: text,
  code_challenge_method: z.literal("S256"),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  scope: z.string().max(256).optional(),
}).strip();
export type Authorization = z.infer<typeof authorization>;
export type Pending = { input: Authorization; until: number; staffId?: string; nonce: string };
declare module "express-session" {
  interface SessionData {
    mcpConsents?: Record<string, Pending>;
  }
}

export function checkResource(value: string) {
  if (value !== resource) throw new OAuthError(400, "invalid_target");
}
export async function validateAuthorization(
  input: unknown,
  fetcher: typeof fetch = fetch,
  allowed = configuredClientIds(),
) {
  const v = authorization.parse(input);
  checkResource(v.resource);
  scopes(v.scope);
  const client = new URL(v.client_id);
  if (
    !allowed.includes(v.client_id) || client.origin !== "https://claude.ai" || client.username ||
    client.password || client.search || client.hash ||
    client.href !== v.client_id
  ) throw invalid();
  const isCode = v.client_id === codeClient;
  const loopbackPattern = /^http:\/\/(localhost|127\.0\.0\.1)(?::([1-9]\d{0,4}))?\/callback$/;
  const loopback = loopbackPattern.exec(v.redirect_uri);
  if (isCode ? !loopback : v.redirect_uri !== "https://claude.ai/api/mcp/auth_callback") throw invalid();
  const limit = 32768;
  const res = await fetcher(client, {
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(4000),
    headers: { Accept: "application/json" },
  });
  if (!res.ok || !res.body || Number(res.headers.get("content-length")) > limit) throw invalid();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > limit) {
      await reader.cancel();
      throw invalid();
    }
    chunks.push(value);
  }
  const meta = z.object({
    client_id: idUrl,
    redirect_uris: z.array(idUrl).min(1).max(16),
    token_endpoint_auth_method: z.literal("none"),
  }).parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  const registered = meta.redirect_uris.some((uri) =>
    isCode ? loopbackPattern.exec(uri)?.[1] === loopback![1] : uri === v.redirect_uri
  );
  if (meta.client_id !== v.client_id || !registered) throw invalid();
  return v;
}

const common = { client_id: idUrl, resource: z.string() };
const tokenText = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const tokenRequest = z.discriminatedUnion("grant_type", [
  z.object({
    ...common,
    grant_type: z.literal("authorization_code"),
    code: tokenText,
    redirect_uri: idUrl,
    code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
  }).strip(),
  z.object({
    ...common,
    grant_type: z.literal("refresh_token"),
    refresh_token: tokenText,
    scope: z.string().max(256).optional(),
  }).strip(),
]);
export type Exchange = z.infer<typeof tokenRequest>;
export type Authority = {
  staffId: string;
  role: "owner" | "member";
  connectionId: string;
  clientId: string;
  scopes: string[];
  expiresAt: number;
};
export function grantScopes(role: Authority["role"], consent: string[], token: string[]) {
  return supported.filter((s) =>
    consent.includes(s) && token.includes(s) && (s !== paypleScope || role === "owner")
  );
}
