// 메일·DB 오류의 메시지와 스택에는 수신 주소나 원본 입력이 들어갈 수 있다.
export function intakeError(error: unknown) {
  const field = (value: unknown) =>
    typeof value === "string" && /^[A-Za-z0-9_]{1,48}$/.test(value) ? value : undefined;
  if (!error || typeof error !== "object") return { name: "UnknownError" };
  const e = error as { name?: unknown; code?: unknown; cause?: { code?: unknown } };
  const code = field(e.code) ?? field(e.cause?.code);
  return { name: field(e.name) ?? "UnknownError", ...(code && { code }) };
}
