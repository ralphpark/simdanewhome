import Anthropic from "@anthropic-ai/sdk";

export function isCreditError(error: unknown): boolean {
  if (!(error instanceof Anthropic.APIError)) return false;
  if (error.status === 402) return true;
  if (error.status === 429) return error.errorCode === "enforced_spend_limit_reached";
  if (error.status !== 400) return false;
  // 기존 크레딧 부족 400에는 안정적인 error_code가 없어 이 경우만 문구를 비교한다.
  // APIError.message는 JSON 전체를 포함할 수 있으므로 JSON이면 실제 메시지만 본다.
  const body = error.error;
  const message = body && typeof body === "object"
    ? error.apiMessage ?? ("message" in body ? body.message : undefined)
    : error.message;
  return typeof message === "string" && /credit balance/i.test(message);
}

export type ModelRequest = Pick<Anthropic.MessageStreamParams, "system" | "messages" | "tools" | "max_tokens">;
export type ModelRoute = "primary" | "fallback";
export type ModelCall = (request: ModelRequest, historyRoute?: ModelRoute, primaryOnly?:boolean) => Promise<{
  route: ModelRoute;
  reply: Pick<Anthropic.Message, "content" | "stop_reason"> | null;
}>;

export function createModelRouter(env: NodeJS.ProcessEnv, now = Date.now, fetchImpl = fetch, streamTimeoutMs = 120_000): ModelCall {
  const options = { fetch: fetchImpl, logLevel: "off" as const };
  const primary = {
    client: new Anthropic({ ...options, apiKey: env.ANTHROPIC_API_KEY, baseURL: "https://api.anthropic.com" }),
    model: env.SLACK_BOT_MODEL || "claude-opus-5-5",
  };
  const fallback = env.PROXY_API_KEY?.trim() ? {
    client: new Anthropic({ ...options, apiKey: env.PROXY_API_KEY, baseURL: env.PROXY_BASE_URL || "http://127.0.0.1:8317" }),
    model: env.SLACK_BOT_FALLBACK_MODEL || "claude-sonnet-5-5",
  } : undefined;
  let fallbackUntil = 0;

  async function call(endpoint: typeof primary, request: ModelRequest, historyRoute?: ModelRoute) {
    const route: ModelRoute = endpoint === primary ? "primary" : "fallback";
    // 다른 모델이 서명한 thinking 블록을 보내기 전에 새 경로를 호출자에게 알린다.
    if (historyRoute && historyRoute !== route) return { route, reply: null };
    const started = now();
    const metadata = { route, model: endpoint.model };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const stream = endpoint.client.messages.stream({ ...request, model: endpoint.model });
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new DOMException("모델 응답 제한 시간을 초과했습니다.", "ModelTimeout"));
          stream.abort();
        }, streamTimeoutMs);
      });
      const reply = await Promise.race([stream.finalMessage(), deadline]);
      console.info("model_response", { ...metadata, input_tokens: reply.usage.input_tokens,
        output_tokens: reply.usage.output_tokens, elapsed_ms: now() - started });
      return { route, reply };
    } catch (error) {
      console.error("model_error", { ...metadata, elapsed_ms: now() - started,
        kind: error instanceof Error ? error.name : "UnknownError",
        status: error instanceof Anthropic.APIError ? error.status : undefined });
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  return async (request, historyRoute, primaryOnly) => {
    if(primaryOnly) return call(primary,request,historyRoute);
    if (fallback && now() < fallbackUntil) return call(fallback, request, historyRoute);
    if (fallbackUntil) {
      fallbackUntil = 0;
      console.info("model_route", { route: "primary", model: primary.model });
    }
    try {
      return await call(primary, request, historyRoute);
    } catch (error) {
      if (!fallback || !isCreditError(error)) throw error;
      if (now() >= fallbackUntil) {
        fallbackUntil = now() + 30 * 60_000;
        console.info("model_route", { route: "fallback", model: fallback.model });
      }
      return call(fallback, request, historyRoute);
    }
  };
}
