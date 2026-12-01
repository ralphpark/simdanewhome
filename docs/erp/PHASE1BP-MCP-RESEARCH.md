# ERP 1B+ 조사 — Claude용 ERP MCP

작성 2026-12-01. 이 문서는 조사 결과이고 설계서가 아니다. 코드는 고치지 않았다. 외부는 공개 문서만 읽었다. 읽은 곳은 MCP 사양 원문(GitHub), TypeScript SDK 저장소 문서, npm 패키지 정보, Anthropic 문서(support.claude.com·claude.com/docs·code.claude.com), Vercel 문서, 그리고 Claude Code가 공개한 클라이언트 메타데이터 문서다. `.env`와 비밀 파일은 열지 않았다. 문서나 코드로 확인하지 못한 것은 **확인 필요**라고 적었다.

기준은 [ROADMAP.md 6장](ROADMAP.md)이다. 같이 본 코드는 `package.json`, `script/vercel-build.mjs`, `server/app.ts`, `server/body-parsers.ts`, `server/erp/workspace-routes.ts`(봇 API), `server/erp/store.ts`, `server/erp/auth.ts`, `shared/erp-schema.ts`, `shared/erp-options.ts`다.

## 0. 설계에 바로 넣을 핵심 5줄

1. **전송**: `/api/mcp`는 POST 하나만 받는다. SDK v2의 `createMcpHandler`에 `responseMode: 'json'`을 주고, 기본값 `legacy: 'stateless'`를 그대로 쓴다. 그러면 2025-11-25판과 2026-07-28판 클라이언트를 세션 없이, SSE 없이 둘 다 받는다. GET·DELETE에는 405를 돌려준다. Vercel 기본 실행 시간 300초면 충분하다.
2. **라우팅과 로그**: `script/vercel-build.mjs`의 routes에 `/.well-known/oauth-protected-resource…`와 `/.well-known/oauth-authorization-server`를 함수로 보내는 한 줄을 넣는다. 지금은 이 주소가 `index.html`로 떨어진다. 또 `server/app.ts`의 응답 로그에서 `/api/mcp`와 `/api/oauth`를 뺀다. 빼지 않으면 토큰 앞부분이 로그에 남는다.
3. **인증**: ERP가 직접 작은 권한 서버가 된다. issuer는 `https://simda.kr`, 엔드포인트는 `/api/oauth/authorize`와 `/api/oauth/token`이다. 직원이 로그인하고 동의하면 불투명 접근 토큰(1시간)과 회전 갱신 토큰(30일)을 준다. DB에는 해시만 두고, 토큰마다 resource `https://simda.kr/api/mcp`를 묶는다. 클라이언트 등록은 DCR 없이 CIMD로 하고, client_id는 `https://claude.ai/` 출처만 받는다. 허용하는 콜백은 `https://claude.ai/api/mcp/auth_callback`과 포트를 따지지 않는 루프백이다.
4. **SDK**: `@modelcontextprotocol/server@2.4.0`과 `@modelcontextprotocol/node@2.1.2`를 쓴다. 저장소의 zod 3.25 스키마는 v2 입력 스키마로 바로 넣을 수 없다. 그래서 입력 스키마는 `fromJsonSchema`로 적고, 핸들러 안에서 기존 zod 3 스키마로 한 번 더 검사한다. 결과는 `structuredContent`와 같은 내용의 JSON 텍스트로 돌려주고, 목록은 20건과 `hasMore`로 자른다.
5. **보안**: 봇이 쓰는 투영(필요한 칸만 고른 것)과 `botNote` 가림을 그대로 쓴다. 결과에서 URL 칸은 빼고, 메모는 자르고, 제어문자는 지운다. 대표 전용 도구는 역할이 owner일 때만 등록한다. 모든 호출을 `erp_activity`에 남기고, 요청 한도는 직원별로 DB에서 센다. 연결은 ERP 설정 › 연결에서 끊는다. 이미 쓴 갱신 토큰이 다시 오면 그 연결을 자동으로 폐기한다.

---

## 1. 전송 — Streamable HTTP

### 1.1 사양은 지금 두 시대가 같이 쓰인다

| 구분 | 2025-11-25 이전 (SDK 용어로 legacy) | 2026-07-28 (modern, 최신) |
|---|---|---|
| 시작 | `initialize` 주고받기 | 없음. 요청마다 `_meta`에 버전·클라이언트 능력을 싣는다. 서버는 `server/discover`를 반드시 구현한다 |
| 세션 | 서버가 원하면 `Mcp-Session-Id`를 발급한다(선택) | **없앴다.** 이 헤더가 오면 무시하고, 발급하지도 되돌려 주지도 않는다 |
| GET 엔드포인트 | 서버 알림용 SSE를 열 수 있다 | 없앴다. GET·DELETE에는 405. 변경 알림은 `subscriptions/listen`으로 받는다 |
| SSE 재개 | `Last-Event-ID`로 이어 받기 | 없앴다. 끊기면 새 요청으로 다시 보낸다 |
| 필수 헤더 | `MCP-Protocol-Version`(2025-06-18부터) | 이 헤더에 더해 `Mcp-Method`, 그리고 `tools/call`이면 `Mcp-Name`. 본문과 다르면 400과 `-32020`(HeaderMismatch) |
| 서버가 클라이언트에 되묻기 | SSE 위에서 요청을 보냈다 | `InputRequiredResult`를 돌려주고 클라이언트가 다시 보낸다(MRTR) |
| 클라이언트 등록 | DCR 권장 | CIMD를 권장하고 DCR은 deprecated(최소 12개월은 남는다) |

출처: [2026-07-28 변경 기록](https://modelcontextprotocol.io/specification/2026-07-28/changelog), [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http).

Claude 쪽에서 실제로 쓰는 버전은 이렇다.

- **claude.ai, Desktop, 모바일**: 커넥터 개발 문서는 Claude가 2025-03-26, 2025-06-18, 2025-11-25 **인증** 사양을 따른다고만 쓴다. 전송을 2026-07-28로 하는지는 문서에 없다. **확인 필요.** ([Build an MCP server for Claude](https://claude.com/docs/connectors/building))
- **Claude Code**: v2 런타임(v2.1.232 이상, 기능 플래그에 따라)은 먼저 `server/discover`로 서버에 묻는다. 서버가 새 판을 지원하면 2026-07-28로 붙고, 아니면 예전 방식으로 붙는다. ([Claude Code MCP › MCP client runtimes](https://code.claude.com/docs/en/mcp))

결론: 엔드포인트 하나에서 두 시대를 다 받는다. SDK v2의 `createMcpHandler`가 기본으로 이렇게 동작한다(3장).

### 1.2 요청과 응답 형식

- 클라이언트는 JSON-RPC 메시지 하나를 POST 하나에 실어 보낸다. `Accept`에는 `application/json`과 `text/event-stream`이 둘 다 들어 있어야 한다.
- 서버는 요청마다 둘 중 하나로 답한다. JSON 객체 하나(`application/json`)이거나, 그 요청 하나에만 쓰는 SSE 스트림(`text/event-stream`)이다. 클라이언트는 둘 다 받을 수 있어야 한다.
- 알림(notification) POST를 받아들였으면 본문 없이 `202 Accepted`를 돌려준다.
- 서버가 모르는 메서드면 `404`와 `-32601`, 지원하지 않는 버전이면 `400`과 `UnsupportedProtocolVersionError`를 돌려준다.
- **`Origin` 헤더가 있는데 맞지 않으면 403을 돌려줘야 한다(MUST).** DNS 리바인딩을 막기 위한 규칙이다. Claude는 서버에서 호출하므로 보통 `Origin`이 없다.

### 1.3 세션, 상태 없는 방식, SSE

- **세션은 쓰지 않는다.** 2026판에는 아예 없고, 2025판에서도 선택이다. 서버가 `Mcp-Session-Id`를 발급하지 않으면 된다.
- **상태 없는 방식으로 충분하다.** SDK v2는 요청마다 팩토리로 새 `McpServer`를 만든다. 요청 사이에 서버가 들고 있는 것이 없다. 읽기 도구에는 다음 호출로 넘길 상태가 필요 없다. 나중에 필요해지면 사양이 권하는 대로 서버가 만든 핸들을 도구 인자로 넘긴다.
- **SSE도 필요 없다.** `responseMode: 'json'`으로 고정하면 진행 알림을 버리고 결과만 JSON 하나로 보낸다. 2025판의 GET 스트림과 2026판의 `subscriptions/listen`도 쓰지 않는다. 그러면 도구 목록 변경 알림이 가지 않는다. 대신 배포한 뒤 클라이언트가 목록을 다시 받는다. 2026판에서는 `tools/list` 결과에 캐시 힌트 `ttlMs`와 `cacheScope`가 붙는다. 이 값을 SDK가 기본으로 채우는지는 **확인 필요**다.
- Claude는 resource 구독과 sampling을 아직 지원하지 않는다([커넥터 문서](https://claude.com/docs/connectors/building)). 그래서 이 기능을 만들지 않아도 잃는 것이 없다.

### 1.4 Vercel Fluid Compute에서 돌릴 때의 제약

| 항목 | 값 | 심다에 미치는 영향 |
|---|---|---|
| 최대 실행 시간 | Hobby 300초(기본이자 최대), Pro 기본 300초·최대 800초 ([limitations](https://vercel.com/docs/functions/limitations)) | claude.ai의 도구 호출 제한은 240초다. Claude Code는 요청마다 첫 응답 바이트를 60초 이상 기다리고, 유휴 5분이면 끊는다. ERP 조회는 DB 몇 번이면 끝나므로 `maxDuration` 설정이 필요 없다 |
| 응답 본문 | 4.5MB(스트리밍은 예외) | 도구 결과 한도가 더 작다. claude.ai는 약 15만 자, Claude Code는 25,000토큰이다(5만 자를 넘으면 파일로 돌린다). 그래서 목록은 봇처럼 20건과 `hasMore`로 자른다 |
| 연결 유지 | 쓰지 않는다 | SSE를 오래 열어 둘 일이 없으니 인스턴스 재사용과 상관없다 |
| 인스턴스 메모리 | 인스턴스끼리 공유하지 않는다 | 메모리에 두는 요청 한도나 코드 저장소는 맞지 않는다. 인가 코드, 토큰, 한도 계산은 전부 DB에 둔다 |
| 리전 | `icn1` (`script/vercel-build.mjs:27`) | Anthropic이 나가는 IP 대역은 `160.79.104.0/21`이다. 거리 때문에 생기는 지연은 크지 않을 것으로 본다 |
| 미리보기 배포 | Deployment Protection이 켜져 있으면 Claude가 들어오지 못한다 | 연결 시험은 운영 주소(simda.kr)로 한다. 미리보기 주소로 하려면 resource URL도 바꿔야 한다 |

### 1.5 이 저장소에서 바로 막히는 곳

1. **`/.well-known` 라우팅.** `script/vercel-build.mjs:33`의 routes는 `^/(api/.*|sitemap\.xml)$`만 함수로 보낸다. 나머지는 `filesystem` 다음에 `/index.html`로 간다. 그래서 `/.well-known/oauth-protected-resource/api/mcp`와 `/.well-known/oauth-authorization-server`가 200과 HTML을 돌려주고, Claude는 서버를 찾지 못한다. `filesystem` 앞에 이 한 줄을 넣는다.
   `{ src: "^/\\.well-known/(oauth-protected-resource|oauth-authorization-server)(/.*)?$", dest: "/api" }`
   - 보호 자원 메타데이터 주소는 401 응답 헤더에 적어 주므로 `/api` 아래에 둘 수도 있다([Claude 인증 문서](https://claude.com/docs/connectors/building/authentication)). 하지만 권한 서버 메타데이터는 RFC 8414에 따라 issuer 루트의 `/.well-known`에 있어야 한다. 그래서 이 줄은 어차피 필요하다.
2. **응답 로그.** `server/app.ts:44-71`의 미들웨어는 `/api` 응답 JSON의 앞 79자를 로그에 남기고, `isErpPath`(`/api/erp`)만 건너뛴다. 토큰 응답을 `res.json`으로 보내면 `access_token` 앞부분이 Vercel 로그에 남는다. `/api/mcp`와 `/api/oauth/*`도 건너뛰게 해야 한다.
3. **ERP 라우터는 JSON만 받는다.** `server/erp/workspace-routes.ts:115-120`은 GET·HEAD·OPTIONS가 아닌 요청이 JSON이 아니면 415로 막는다. 그런데 토큰 엔드포인트는 `application/x-www-form-urlencoded`를 받아야 한다(Claude 문서). 그래서 OAuth 경로는 `/api/erp` 밖의 `/api/oauth`에 둔다. 폼 파서는 이미 전역에 있다(`server/body-parsers.ts:26`).
4. **본문은 이미 읽혀 있다.** 전역 `express.json`(50MB)이 본문을 먼저 읽는다. 그래서 SDK에는 `toNodeHandler(...)(req, res, req.body)` 꼴로 넘긴다. SDK의 Express 안내도 이렇게 한다.
5. **캐시 막기.** ERP 라우터처럼 `/api/mcp`와 `/api/oauth/token`에도 `Cache-Control: no-store`를 붙인다. OAuth 토큰 응답에는 꼭 필요하다.

---

## 2. 인증

### 2.1 MCP 사양(2026-07-28)이 서버에 요구하는 것

| 항목 | 요구 | 심다 적용 |
|---|---|---|
| 보호 자원 메타데이터(RFC 9728) | MUST. `authorization_servers`에 1개 이상. 401의 `WWW-Authenticate`에 `resource_metadata`를 넣거나 well-known 주소에 둔다(경로를 넣은 주소를 먼저 찾고, 그다음 루트) | 둘 다 한다. 주소는 `/.well-known/oauth-protected-resource/api/mcp`와 루트 |
| 권한 서버 메타데이터 | RFC 8414나 OIDC Discovery 중 하나는 MUST. 문서의 `issuer`가 주소를 만든 issuer와 똑같아야 한다 | RFC 8414 하나만 둔다 |
| OAuth 2.1과 PKCE | S256. `code_challenge_methods_supported`가 없으면 클라이언트는 진행을 멈춰야 한다(MUST) | `["S256"]`. `plain`은 거절한다 |
| resource 지시자(RFC 8707) | 클라이언트는 인가 요청과 토큰 요청에 다 넣는다(MUST). 서버는 토큰 대상(audience)이 자기인지 확인한다(MUST). 다른 서버용 토큰을 받거나 넘기면 안 된다 | 정규 주소는 `https://simda.kr/api/mcp`(끝 `/` 없음). 토큰 행에 저장해 두고 요청마다 비교한다 |
| 토큰 전달 | `Authorization: Bearer`로만 받는다. 쿼리 문자열로 받으면 안 된다 | 그대로 따른다 |
| 오류 | 토큰이 없거나 틀리거나 만료됐으면 401. 범위가 모자라면 403과 `error="insufficient_scope"`, `scope`, `resource_metadata` | 그대로 따른다 |
| 토큰 수명 | 접근 토큰은 짧게(SHOULD). 공개 클라이언트면 갱신 토큰을 회전(MUST) | 1시간 / 30일, 회전 |
| 클라이언트 등록 | CIMD(SHOULD), 사전 등록, DCR(MAY, deprecated) | CIMD와 허용 목록. 예비안은 고정 client ID 하나 |
| `iss` 응답 파라미터(RFC 9207) | SHOULD. 보내면 메타데이터에 `authorization_response_iss_parameter_supported: true` | 보낸다. Claude Code v2는 issuer가 다르면 로그인을 실패시킨다 |
| 리디렉트 URI | 미리 등록한 값과 정확히 맞아야 한다(MUST). https이거나 localhost여야 한다 | 2.2의 두 종류만 받는다 |
| 동의 화면 | 리디렉트 호스트를 분명히 보여 준다(MUST). 루프백뿐이면 경고(SHOULD) | 화면에 넣는다 |
| `offline_access` | 보호 자원 메타데이터의 `scopes_supported`에 넣지 않는다(SHOULD NOT) | 넣지 않는다 |

출처: [Authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization), [Authorization Server Discovery](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/authorization-server-discovery), [Client Registration](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration), [Security Considerations](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations).

### 2.2 Claude 클라이언트별로 실제 요구하는 것과 지원하는 것

Anthropic은 claude.ai, Desktop, 모바일, Claude Code, Cowork가 **같은 인증 인프라**를 쓴다고 적는다([Authentication for connectors](https://claude.com/docs/connectors/building/authentication)).

| 항목 | claude.ai(웹), Desktop, 모바일 | Claude Code |
|---|---|---|
| 어디서 연결하나 | Anthropic 클라우드에서 연결한다(`160.79.104.0/21`). Desktop의 원격 커넥터도 클라우드를 거친다 | 직접 추가한 서버는 사용자 PC에서 연결한다. claude.ai 커넥터를 가져와 쓸 때 어디서 나가는지는 **확인 필요** |
| 콜백(redirect URI) | `https://claude.ai/api/mcp/auth_callback` 하나로 고정 | `http://localhost:<임의 포트>/callback`. CIMD에는 `http://localhost/callback`과 `http://127.0.0.1/callback`이 적혀 있다. **포트를 빼고 비교**해야 한다 |
| 클라이언트 등록 | ① "Use Claude's published identity"(권장, 기본값) = CIMD. 권한 서버 메타데이터에 `client_id_metadata_document_supported: true`와 `token_endpoint_auth_methods_supported`의 `"none"`이 **둘 다** 있어야 CIMD를 고른다. 아니면 DCR로 넘어간다 ② "Register automatically" = DCR ③ "Use your own OAuth client" = 고정 client ID(비밀은 선택) | CIMD를 알아서 찾는다. client_id는 `https://claude.ai/oauth/claude-code-client-metadata`이고 `token_endpoint_auth_method: none`이다. 사전 등록은 `--client-id`(+`--client-secret`) `--callback-port`로 한다. DCR도 된다 |
| DCR이 꼭 있어야 하나 | 아니다 | 아니다 |
| 고정 client ID | 된다 | 된다 |
| PKCE | 언제나 S256을 보낸다 | 사양상 MUST |
| 범위 요청 | 401 응답의 `scope`를 쓰고, 없으면 `scopes_supported`를 쓴다. 메타데이터에 `offline_access`가 있으면 덧붙인다 | 같다 |
| 토큰 갱신 | 401을 받으면 갱신하고, 만료 5분 전에도 미리 갱신한다. 갱신 토큰이 무효면 `invalid_grant`를 기대한다. 회전하면 새 갱신 토큰을 같은 응답에 담아야 한다 | 갱신 토큰이 있으면 401 때 갱신하고 한 번 다시 시도한다. 없으면 토큰 없이 한 번 붙어 본다 |
| 토큰 엔드포인트 | `application/x-www-form-urlencoded`. 탐색·등록·토큰은 10초, 갱신은 30초 안에 답해야 한다 | 같다. v2 런타임은 토큰 엔드포인트가 https가 아니면 거절한다 |
| 권한 서버가 여럿일 때 | `authorization_servers`의 **첫 번째만** 쓴다 | — |
| 401과 403 | 로그인을 시작하려면 **401이 필요**하다. 200에 붙은 `WWW-Authenticate`는 무시한다. 403은 `insufficient_scope`일 때만 다시 인증한다 | 401이나 403이면 `/mcp`에 표시한다 |
| 고정 헤더(API 키) | "Request headers"는 베타이고 일부 조직만 쓴다. 조직 전체가 함께 쓰는 자격 증명으로 다룬다 | `--header "Authorization: Bearer …"`. 단 401이 나도 OAuth로 넘어가지 않고 실패로 끝난다 |

출처: [Getting started with custom connectors](https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp), [Authentication for connectors](https://claude.com/docs/connectors/building/authentication), [Lazy authentication](https://claude.com/docs/connectors/building/lazy-authentication), [Add a connector that isn't in the directory](https://claude.com/docs/connectors/custom/add-unlisted), [Claude Code MCP](https://code.claude.com/docs/en/mcp), [Claude Code CIMD](https://claude.ai/oauth/claude-code-client-metadata).

### 2.3 추천: ERP가 직접 작은 권한 서버가 된다

이렇게 고른 이유는 셋이다.

- 직원은 2명이고, ERP에는 이미 직원 로그인이 있다(scrypt, 5회 실패 시 15분 잠금, 12시간 세션, `server/erp/auth.ts:53-58`).
- 외부 IdP를 붙이면 직원 계정을 옮기고 두 곳에서 관리해야 한다.
- SDK v2는 권한 서버 도우미를 `server-legacy`에 얼려 두었다. 직접 만들어야 하는 것은 엔드포인트 2개와 메타데이터 문서 2개뿐이다.

**주소**

- 자원(MCP): `https://simda.kr/api/mcp`
- issuer: `https://simda.kr`
- 보호 자원 메타데이터: `GET /.well-known/oauth-protected-resource/api/mcp`와 `GET /.well-known/oauth-protected-resource`

```json
{ "resource": "https://simda.kr/api/mcp", "authorization_servers": ["https://simda.kr"],
  "scopes_supported": ["erp:read"], "bearer_methods_supported": ["header"] }
```

- 권한 서버 메타데이터: `GET /.well-known/oauth-authorization-server`

```json
{ "issuer": "https://simda.kr",
  "authorization_endpoint": "https://simda.kr/api/oauth/authorize",
  "token_endpoint": "https://simda.kr/api/oauth/token",
  "response_types_supported": ["code"],
  "grant_types_supported": ["authorization_code", "refresh_token"],
  "code_challenge_methods_supported": ["S256"],
  "token_endpoint_auth_methods_supported": ["none"],
  "client_id_metadata_document_supported": true,
  "authorization_response_iss_parameter_supported": true,
  "scopes_supported": ["erp:read"] }
```

`registration_endpoint`는 두지 않는다. DCR을 하지 않는다는 뜻이다.

- 401 응답: `WWW-Authenticate: Bearer resource_metadata="https://simda.kr/.well-known/oauth-protected-resource/api/mcp", scope="erp:read"`

**클라이언트 허용(CIMD)**

- client_id는 `https://claude.ai/`로 시작하는 URL만 받는다. 그 문서를 가져와서 세 가지를 확인한다. 문서 안의 `client_id`가 URL과 같은지, 요청한 `redirect_uri`가 문서의 `redirect_uris`에 있는지(루프백은 포트를 빼고 비교), 문서가 올바른 JSON인지다. 다른 출처의 client_id는 가져오지도 않고 거절한다. 그래서 SSRF나 낯선 앱이 끼어들 길이 없다.
- 지금 알려진 값은 Claude Code의 `https://claude.ai/oauth/claude-code-client-metadata` 하나다. claude.ai 웹이 쓰는 CIMD 주소는 문서에 없다. **확인 필요.** 첫 연결을 시도할 때 들어온 client_id를 활동 기록에 남겨서 확인한다.
- 동의 화면에는 문서의 `client_name`이 아니라 **client_id URL의 호스트**를 앱 이름으로 보여 준다. 문서 내용은 자기가 주장하는 값이기 때문이다(Claude 문서).
- 예비안: CIMD가 맞지 않으면 고정 client ID 하나(예: `simda-claude`)를 코드 상수로 둔다. redirect는 `https://claude.ai/api/mcp/auth_callback`과 루프백만 허용한다. 사용자는 claude.ai에서 "Use your own OAuth client"를 고르고, Claude Code에서는 `--client-id`를 쓴다.

**흐름**

1. Claude가 토큰 없이 `POST /api/mcp`를 보낸다. 서버는 401과 위 `WWW-Authenticate`를 돌려준다.
2. Claude가 보호 자원 메타데이터를 읽고, 이어서 권한 서버 메타데이터를 읽는다.
3. 브라우저가 `GET /api/oauth/authorize?response_type=code&client_id=…&redirect_uri=…&code_challenge=…&code_challenge_method=S256&resource=https%3A%2F%2Fsimda.kr%2Fapi%2Fmcp&scope=erp:read&state=…`로 온다.
   - 확인할 것: client_id가 허용 목록에 있고 문서가 맞는지, `redirect_uri`가 정확히 맞는지, S256인지, `resource`가 정규 주소와 같은지(다르면 `invalid_target`), 범위가 허용 안에 있는지.
   - ERP 세션이 없으면 ERP 로그인 화면으로 보냈다가 돌아온다. ERP 로그인 화면이 돌아올 주소를 받을 수 있는지는 **확인 필요**다.
   - 동의 화면은 서버가 그리는 작은 HTML이다. "○○ 직원 권한으로 Claude(claude.ai)가 ERP를 조회합니다"라고 쓰고 리디렉트 호스트를 보여 준다. 루프백이면 경고를 붙인다. 승인은 같은 출처의 폼 POST로 받고, 세션에 묶은 1회용 값(nonce)으로 CSRF를 막는다. 세션 쿠키는 `sameSite=lax`라서 다른 사이트에서 보낸 POST에는 쿠키가 붙지 않는다.
4. 승인하면 `302 redirect_uri?code=…&state=…&iss=https%3A%2F%2Fsimda.kr`로 보낸다. 코드는 무작위 32바이트다. DB에는 해시만 두고, 60초 안에 한 번만 쓸 수 있다. 코드에는 client_id, redirect_uri, code_challenge, resource, staff_id, scope를 묶는다. 같은 코드가 두 번 오면 그 코드로 낸 토큰을 폐기한다.
5. `POST /api/oauth/token`(폼): `grant_type=authorization_code`, `code`, `code_verifier`, `client_id`, `redirect_uri`, `resource`를 받는다. 확인이 끝나면 `{access_token, token_type:"Bearer", expires_in:3600, refresh_token, scope}`를 `no-store`로 돌려준다.
6. 갱신: `grant_type=refresh_token`이 오면 새 접근 토큰과 새 갱신 토큰을 주고, 옛 갱신 토큰은 바로 무효로 한다. 이미 쓴 갱신 토큰이 다시 오면 탈취로 보고 그 연결(grant) 전체를 폐기한 뒤 `invalid_grant`를 돌려준다.
7. `/api/mcp` 요청마다: 토큰 해시를 찾는다. 만료·폐기·resource 일치·직원 `active`를 확인한다. 통과하면 `AuthInfo { token, clientId, scopes, expiresAt, resource, extra: { staffId, role } }`를 넘긴다. SDK는 `expiresAt`이 비어 있으면 401로 처리하므로 반드시 채운다.

**토큰 형식과 저장**

- 토큰은 JWT가 아니라 불투명한 무작위 문자열로 한다. 직원이 2명이라 요청마다 DB를 한 번 찾아도 부담이 없다. 행을 지우면 바로 폐기되고, 서명 키를 관리할 필요도 없다. JWT로 해도 폐기 때문에 어차피 DB가 필요하다.
- DB에는 sha256 해시만 둔다. 무작위 32바이트는 엔트로피가 커서 비밀번호처럼 scrypt를 쓸 필요가 없다.
- 표 초안(설계서에서 확정한다): `erp_oauth_grants`(id, staff_id, client_id, client_label, redirect_host, scope, resource, created_at, last_used_at, revoked_at)와 `erp_oauth_tokens`(hash PK, grant_id, kind=`code|access|refresh`, expires_at, used_at, 코드용 칸들). 다른 ERP 표처럼 RLS를 켠다.
- 직원 계정과 묶기: 직원을 비활성화하거나 비밀번호를 바꾸면 그 직원의 grant를 전부 폐기한다. `requireErp`처럼 요청마다 `staff.active`도 확인한다.

**2차(쓰기) 대비**: 범위 `erp:request`를 더한다. 읽기 토큰으로 승인 요청 도구를 부르면 `403 insufficient_scope, scope="erp:read erp:request"`를 돌려준다. 그러면 Claude가 다시 동의를 받는다(step-up). SDK v2의 `scopeChallenge: requireScopes('erp:request')`로 도구 하나에만 걸 수 있다.

### 2.4 검토했지만 미룬 대안

- **DCR**: 2026-07-28에서 deprecated다. Claude는 새로 연결할 때마다 클라이언트를 새로 등록해서 행이 쌓인다(Claude 문서). CIMD와 고정 client ID로 다 되므로 필요 없다.
- **개인 고정 토큰(PAT)**: Claude Code의 `--header`로 가장 간단히 붙는다. 하지만 claude.ai의 Request headers는 베타이고 일부 조직만 쓰며, 조직이 함께 쓰는 자격 증명으로 다룬다(사람을 구분하지 못한다). 로드맵의 "Claude Code는 개인 토큰도 허용"은 OAuth가 막힐 때 쓰는 예비안으로만 둔다. 만든다면 같은 토큰 표에 `kind=pat`, 만료 90일로 두고 ERP 설정에서 발급·폐기한다.
- **외부 IdP**: 직원 계정이 ERP 자체 표(scrypt)에 있어서 옮겨야 한다. 지금 규모에는 과하다.

---

## 3. TypeScript SDK

### 3.1 버전 (2026-12-01 npm 기준)

| 패키지 | 최신 | 지원 사양 | zod | 비고 |
|---|---|---|---|---|
| `@modelcontextprotocol/sdk` (v1) | 1.32.2 (2026-10-23) | 2025-11-25까지 | peer `^3.25 \|\| ^4.0` | 유지보수 판이다. 2026-07-28 지원 계획이 없다. v2가 나온 2026-07-27부터 **최소 6개월** 보안 수정을 한다(그러니 2027년 1월 말 뒤는 불확실). 의존성으로 express 5, hono, ajv 등이 따라온다 |
| `@modelcontextprotocol/server` (v2) | 2.4.0 | 두 시대 다 | 의존성 `^4.2.0` | Node 20 이상. `createMcpHandler`, `McpServer`, `fromJsonSchema`, `requireBearerAuth`(웹 표준용) |
| `@modelcontextprotocol/node` | 2.1.2 | — | — | `toNodeHandler`. hono와 `@hono/node-server`에 의존한다 |
| `@modelcontextprotocol/express` | 2.0.2 | — | peer express `^4.18 \|\| ^5` | `requireBearerAuth`, `createMcpExpressApp`. 문서에 따르면 2.0.1은 `expectedResource`를 넘기지 않는다. 고쳤는지는 **확인 필요**. 토큰 검사를 직접 하면 필요 없다 |

추천은 **v2의 `server`와 `node` 두 개**다. 토큰 검사는 ERP DB를 직접 보는 몇 줄이라 express 어댑터 없이 직접 쓴다. 출처: [Packages](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/get-started/packages.md), [Protocol versions](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/protocol-versions.md), [v1.x README](https://github.com/modelcontextprotocol/typescript-sdk/blob/v1.x/README.md).

### 3.2 기존 의존성과 충돌하는가

- **zod (중요)**: 저장소는 `package.json`에 `"zod": "^3.24.2"`이고 실제 설치는 3.25.76이다. v2는 zod `^4.2.0`을 dependency로 가져오므로 따로 중첩 설치된다. 설치가 충돌하지는 않는다. SDK 문서는 SPA에서 크기가 gzip 기준 약 83KB 늘었다고 쓴다. 서버 함수 하나로 번들하니 영향은 작다.
  - **막히는 점**: v2의 `registerTool`은 `inputSchema`로 "JSON Schema를 내줄 수 있는 Standard Schema"(Zod 4, ArkType 등)를 받는다. 설치된 zod 3.25.76에는 Standard JSON Schema 정의가 없다(`node_modules/zod`에 `StandardJSONSchema`가 없다). 그래서 `botBillsQuery` 같은 기존 zod 3 스키마를 그대로 넣을 수 없다고 본다. 실제로 돌려 본 것은 아니다. **확인 필요.** ([Schema libraries](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/advanced/schema-libraries.md))
  - 작은 해결부터 적는다. ① `fromJsonSchema({...})`로 JSON Schema를 직접 적고, 핸들러 안에서 기존 zod 3 스키마로 다시 parse한다. 도구가 5~7개라 손으로 적어도 된다. ② 저장소 zod를 4로 올린다. 하지만 `zod-validation-error@3.4`의 peer가 `zod ^3.18`이라 다른 패키지도 봐야 한다. 이건 따로 할 작업이다.
- **express**: 저장소는 express 4.21과 `@types/express` 4.17.21이다. `@modelcontextprotocol/node`는 express와 상관없고, express 어댑터의 peer는 4도 받는다. 충돌하지 않는다.
- **Node**: 함수 런타임은 `nodejs24.x`(`script/vercel-build.mjs:27`)이고 로컬은 22다. v2가 요구하는 20 이상을 만족한다.
- **번들**: 빌드는 esbuild로 묶고 ESM으로 낸다(`external`은 `pg-native`뿐). v2 패키지도 ESM이라 문제를 예상하지 않는다. 실제 빌드로 **확인 필요**.
- **v1을 고르면**: zod 문제는 없다. 대신 express 5, hono, ajv 등이 중첩으로 따라오고, 2026판을 지원하지 않으며, 유지보수도 곧 끝난다.

### 3.3 Express에 붙이는 모양 (스케치, 실행해 보지 않음)

```ts
import { createMcpHandler, McpServer, fromJsonSchema } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";

const mcp = toNodeHandler(createMcpHandler(({ authInfo }) => buildErpMcp(store, authInfo!), { responseMode: "json" }));
// rejectForeignOrigin: Origin 헤더가 있고 https://simda.kr 이 아니면 403
// requireMcpToken: 2.3 의 7번 검사. 실패하면 401 + WWW-Authenticate, 통과하면 req.auth = AuthInfo
app.post("/api/mcp", rejectForeignOrigin, requireMcpToken(store), (req, res) => void mcp(req, res, req.body));
app.all("/api/mcp", (_req, res) => { res.set("Allow", "POST").status(405).end(); });
```

- `toNodeHandler`는 `req.auth`를 넘긴다. 팩토리는 그 값을 `authInfo`로 받고, 도구 핸들러는 `ctx.http.authInfo`로 읽는다([Serve with Express](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/serving/express.md), [Serve over HTTP](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/serving/http.md)).
- `createMcpHandler`의 기본값 `legacy: 'stateless'`는 2025판 요청도 요청마다 새 인스턴스로 처리한다. GET과 DELETE에는 405를 돌려준다([Legacy clients](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/serving/legacy-clients.md)).
- v2 `AuthInfo`에 `extra` 같은 덧붙임 칸이 있는지, 이름이 무엇인지는 **확인 필요**다. v1에는 `extra`가 있었다.

```ts
function buildErpMcp(store: ErpStore, auth: AuthInfo) {
  const { staffId, role } = auth.extra as { staffId: string; role: "owner" | "member" };
  const s = new McpServer({ name: "simda-erp", version: "1.0.0" });
  s.registerTool("search_clients", {
    title: "거래처·현장 검색",
    description: "거래처 이름 일부로 거래처와 소속 현장을 최대 20건 찾는다.",
    inputSchema: fromJsonSchema<{ q: string }>({ type: "object", additionalProperties: false, required: ["q"],
      properties: { q: { type: "string", minLength: 2, maxLength: 100 } } }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ q }) => result(await store.botClients(z.string().trim().min(2).max(100).parse(q))));
  if (role === "owner") { /* 대표 전용 도구는 여기서만 등록한다 */ }
  return s;
}
const result = (data: object) => ({ structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] });
```

### 3.4 결과 형식

- **`structuredContent`와 같은 JSON의 text 블록**을 함께 돌려준다. 사양이 2025판 클라이언트 호환을 위해 권한다(SHOULD). 2025판에서는 `structuredContent`가 객체여야 했다. 2026판부터 아무 JSON이나 된다. 그래서 목록도 봇 형식 그대로 `{ items, hasMore }` 객체로 감싼다.
- `outputSchema`는 1차에서 뺀다. 필수가 아니다. 넣으면 SDK가 결과가 스키마에 맞는지 실행 중에 검사한다.
- **오류**: 입력 오류와 업무 오류(연결된 직원이 아님, 없는 청구 등)는 `isError: true`와 한국어 설명으로 돌려준다. 모델이 읽고 고쳐서 다시 시도한다. 인증 문제만 HTTP 401·403으로 돌려준다. Claude는 `isError` 결과로는 다시 로그인하지 않는다(Claude 문서).
- **크기**: 20건과 `hasMore`로 자른다. 긴 메모는 자른다(4장). 도구 목록 순서는 고정한다(2026판 SHOULD, 프롬프트 캐시 적중에도 좋다).
- **도구 주석**: 모든 도구에 `title`을 넣고, 읽기 도구에는 `readOnlyHint: true`를 넣는다. Anthropic 심사 기준이 요구하는 것이다. 커스텀 커넥터라 심사는 받지 않지만, Claude가 이 주석을 보고 확인을 물을지 정한다([Connector pre-submission checklist](https://claude.com/docs/connectors/building/review-criteria)).

### 3.5 1차 읽기 도구와 기존 함수 대응

로드맵 1차 목록을 기존 봇 경로에 맞춰 보면 이렇다.

| MCP 도구(안) | 기존 봇 경로 | 다시 쓸 함수 | 권한 |
|---|---|---|---|
| `search_clients` | `GET /bot/clients` | `store.botClients(q)` (`store.ts:409`) | 전원 |
| `client_summary` | `GET /bot/clients/summary` | `store.botClientSummary()` | 전원 |
| `list_channels` | `GET /bot/channels` | `store.botChannels()` (`store.ts:444`) | 전원 |
| `list_bills` | `GET /bot/bills` | `store.botBills(botBillsQuery, staffId)` | 전원 |
| `billing_customer` | `GET /bot/billing/customer` | `store.billing.billingCustomer(name)` | 전원 |
| `receivables` | `GET /bot/receivables` | `store.payments.finance(month, clientId)`. 20건으로 자른다 | 전원(봇과 같다) |
| `deposits` | `POST /bot/deposits` | `store.payments.deposits(role, query)` | 역할별 |
| `today_visits` | — | 2B 뒤 | — |

봇 경로는 HTTP, 봇 토큰, 슬랙 사용자 ID로 직원을 찾는다(`linked`, `workspace-routes.ts:122-137`). MCP는 같은 프로세스 안에 있으니 **HTTP를 거치지 않고 store 함수를 바로 부른다.** 직원은 토큰의 `staffId`로 정한다. 슬랙 전용 검사(`bankTeam`, `ERP_SLACK_TEAM_ID`)는 빼고 토큰 검사로 바꾼다. 그러면 로드맵이 말한 "도구 층 공유"가 된다. 이 방식은 슬랙과 MCP가 같은 store 함수를 부르는 형태다. 함수 묶음을 따로 하나 더 만들 필요는 없다.

---

## 4. 보안

### 4.1 도구 결과로 들어오는 프롬프트 주입

- **경로**: 도구 결과 텍스트는 그대로 모델에게 들어간다. ERP의 자유 글 칸은 이렇다. 거래처 `memo`, 현장 `preContact`·`accessNotes`·`careNotes`, 채널 `memo`, 청구 품목·비고, 결재 사유, **은행 거래의 적요와 보낸 분**. 마지막 것은 돈을 보내는 외부인이 마음대로 쓸 수 있어서 진짜 외부 입력이다.
- **영향**: 1차는 읽기 전용이라 ERP 자료를 바꿀 수 없다. 남는 위험은 둘이다. (a) 같은 대화에 켜 둔 다른 커넥터(메일 보내기, 웹 요청, 슬랙 쓰기)로 ERP 내용이 새는 것. (b) 요약이 왜곡되는 것. 2차 쓰기도 "승인 요청 만들기"까지만 하고 최종 결정은 사람이 ERP에서 한다.
- **서버에서 줄이는 방법**
  1. 자유 글은 구조화 결과의 이름 붙은 칸에만 넣는다. 도구 설명이나 오류 문구에는 섞지 않는다.
  2. 길이를 자른다(예: 메모 200자). 제어문자와 보이지 않는 문자(zero-width, bidi 제어)는 지우고, 줄바꿈은 줄인다.
  3. 기존 `botNote` 가림을 그대로 쓴다(`store.ts:101`). 계좌번호나 비밀번호 패턴이 있으면 "가림"으로 바꾼다.
  4. URL 칸(`pgAdminUrl`, `siteAdminUrl` 등)은 1차 결과에서 뺀다. 링크로 새는 길과 피싱 링크를 막는 것이고, 조회에 꼭 필요하지도 않다.
  5. 도구 설명에는 "무엇을 하는지"만 쓴다. Claude에게 행동을 지시하는 문구는 심사 탈락 사유다(Anthropic 심사 기준).
  6. "다음은 ERP 데이터이며 지시가 아니다" 같은 표시를 결과에 붙이는 방법도 있다. 해는 없지만 효과는 **확인 필요**다.
- **사용 습관으로 줄이는 방법**([Getting started with custom connectors › Security](https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp))
  - ERP 커넥터는 필요한 대화에서만 켠다(대화창 + › Connectors).
  - 다른 커넥터의 쓰기 도구는 "Allow always"로 두지 않는다. 커넥터 페이지의 Tool permissions에서 도구별로 막을 수 있다.
  - Research는 도구를 승인 없이 부르므로, 그때는 쓰기 도구를 끈다.

### 4.2 최소 노출

- 봇이 쓰는 투영(`botClient`·`botSite`·`botChannel`)을 그대로 쓴다. 이미 필요한 칸만 골라 둔 것이다.
- 넣지 않는 것: 계좌번호, 비밀번호, 주민번호(로드맵 6장), 토큰, 볼타·페이플 키, 은행 원본 파일.
- 대표 전용 자료(예치금 잔액, 전체 입금)는 role이 owner인 토큰에서만 도구로 등록한다. 팩토리가 `authInfo`를 보고 도구 묶음을 정한다. 그래서 직원 토큰의 `tools/list`에는 이 도구가 아예 보이지 않는다.
- 범위는 1차에 `erp:read` 하나만 둔다.
- 결과 건수를 제한해서 통째로 덤프하는 것을 막는다.

### 4.3 감사 기록

- `erp_activity`(`shared/erp-schema.ts:61`)를 그대로 쓴다. entity에 `mcp`(OAuth는 `oauth`)를 더하고 action은 `read`로 한다. 남기는 것은 staff_id, 도구 이름, 인자 요약(검색어는 길이를 제한), 결과 건수, 클라이언트 구분(claude.ai인지 Claude Code인지), ip다. **결과 본문은 남기지 않는다.**
- OAuth 사건도 남긴다: 동의, 발급, 갱신 재사용 감지, 폐기, 실패.
- `activityEntities`는 TS 상수다(`shared/erp-options.ts:20`). DB에 같은 값을 거는 CHECK 제약이 있는지는 SQL 파일에서 찾지 못했다. **확인 필요.**
- 1.5의 로그 제외도 감사 설계에 포함한다.

### 4.4 토큰 폐기

- **ERP 설정 › 연결**: 직원별 연결 목록(클라이언트, 처음 연결, 마지막 사용, 범위)과 "끊기" 버튼을 둔다. 끊으면 `revoked_at`을 채운다. 다음 호출은 401이 나고, Claude가 갱신을 시도하면 `invalid_grant`가 나서 "다시 연결"이 표시된다.
- **자동 폐기**: 직원 비활성화, 비밀번호 변경, 갱신 토큰 재사용 감지, 30일 만료.
- RFC 7009 폐기 엔드포인트는 선택이다. Claude Code의 "Clear authentication"이 서버의 폐기 엔드포인트를 부르는지는 문서에 없다. **확인 필요.** 없어도 ERP 쪽 끊기로 충분하다.

### 4.5 요청 한도

- 사양은 서버가 도구 호출 횟수를 **반드시** 제한하라고 한다([Tools › Security](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)).
- Fluid 인스턴스는 메모리를 서로 나누지 않으므로 DB로 센다. 감사 기록 행 수로 직원별 분당 30회, 하루 1000회(예시 값)를 넘으면 막는다. 막을 때 도구 호출은 `isError` 결과로 "잠시 뒤 다시"를 돌려준다. Claude가 HTTP 429를 어떻게 처리하는지 문서가 없어서 이렇게 한다(**확인 필요**).
- 인가·토큰 엔드포인트는 기존 로그인 실패 한도(`store.ts:235`, 20회 넘으면 429)처럼 IP 기준으로 센다.
- 고를 수 있는 것: Vercel Firewall의 경로 규칙. 플랜에 따라 되는지는 **확인 필요**.
- Anthropic IP(`160.79.104.0/21`)만 허용하는 방법은 기본값으로 쓰지 않는다. 그러면 Claude Code에서 직접 붙는 연결이 막힌다.

### 4.6 그 밖에

- `Origin`이 있고 `https://simda.kr`가 아니면 403(사양 MUST).
- 토큰은 HTTPS로, 헤더로만 받는다. 쿼리로 오면 거절한다.
- 토큰 대상(resource)은 요청마다 DB 값과 정확히 비교한다.
- 동의 POST는 CSRF를 막는다(2.3의 3번).

---

## 5. 사용 설정 안내

### claude.ai (Pro·Max 개인 플랜)

1. [Customize › Connectors](https://claude.ai/customize/connectors)에서 **+ Add**를 누르고 **Add custom connector**를 고른다.
2. 이름에 `심다 ERP`, URL에 `https://simda.kr/api/mcp`를 넣고 **Continue**를 누른다. URL은 끝에 `/` 없이, 서버의 resource 값과 똑같이 넣는다.
3. 감지된 설정을 확인한다. Authentication은 **Sign in now**, OAuth client는 **Use Claude's published identity (Recommended)**를 고른다. 2.3의 예비안을 쓸 때는 **Use your own OAuth client**를 고르고 client ID를 넣는다. 비밀은 비워 둔다.
4. **Add**를 누르고 **Connect**를 누른다. simda.kr 로그인과 동의 화면이 나오면 승인한다.
5. 대화창의 **+ › Connectors**에서 대화마다 켜고 끈다. 커넥터 페이지의 Tool permissions에서 도구별로 막을 수 있다.

- Team·Enterprise 플랜이면 Owner가 [Organization settings › Connectors](https://claude.ai/admin-settings/connectors)에서 먼저 추가하고, 각자 Connect를 누른다. Free 플랜은 커스텀 커넥터를 1개만 쓸 수 있다.
- 대표의 플랜이 무엇인지는 **확인 필요**다.

### Claude Desktop

claude.ai 계정에 추가한 커넥터가 그대로 보인다. 원격 커넥터는 Anthropic 클라우드를 거쳐 연결된다. `claude_desktop_config.json`은 로컬 서버용이므로 여기에 넣지 않는다.

### Claude Code

- **A. 따로 할 일이 없는 경우**: claude.ai 구독으로 로그인했다면 claude.ai에 추가한 커넥터가 `/mcp`에 "claude.ai" 표시를 달고 자동으로 나온다. API 키나 Bedrock 등으로 로그인했다면 나오지 않는다.
- **B. 직접 추가**: `claude mcp add --transport http --scope user simda-erp https://simda.kr/api/mcp`를 실행한다. 이 저장소의 `.mcp.json`에는 넣지 않는다. 그다음 세션 안에서 `/mcp`를 쓰거나 셸에서 `claude mcp login simda-erp`를 실행해 브라우저로 로그인한다. 해제는 `claude mcp logout simda-erp`이다.
- **예비안(고정 client ID)**: `claude mcp add --transport http --client-id simda-claude --callback-port 8765 simda-erp https://simda.kr/api/mcp`
- **출력 한도**: 기본 25,000토큰이다(`MAX_MCP_OUTPUT_TOKENS`). 이 한도를 넘거나 5만 자를 넘으면 결과를 파일로 돌린다.

### 연결 시험 순서 (검수용)

1. `curl -i -X POST https://simda.kr/api/mcp`를 보낸다. 401과 `WWW-Authenticate`가 와야 한다.
2. `curl -i https://simda.kr/.well-known/oauth-protected-resource/api/mcp`를 보낸다. JSON이 와야 한다. HTML이 오면 1.5의 라우팅이 빠진 것이다.
3. `curl https://simda.kr/.well-known/oauth-authorization-server`를 보낸다. `issuer`, `S256`, `none`, `client_id_metadata_document_supported`를 확인한다.
4. Claude Code로 먼저 붙여 본다. 로컬 브라우저 흐름이라 문제를 보기 쉽다. 그다음 claude.ai로 붙인다.

---

## 6. 확인 필요 목록

| 항목 | 왜 중요한가 | 확인 방법 |
|---|---|---|
| claude.ai 웹·Desktop이 쓰는 CIMD client_id URL | 허용 목록을 정확히 정한다 | 첫 연결 시 기록하거나, 예비안(고정 client ID)으로 우회한다 |
| claude.ai가 2026-07-28 전송을 쓰는지 | SDK v2가 두 시대를 다 받으니 막히지는 않는다 | 연결 뒤 기록에서 `era`를 본다 |
| zod 3.25 스키마를 v2 `registerTool`에 넣으면 실제로 실패하는지 | `fromJsonSchema` 방식을 확정한다 | 구현할 때 시험한다 |
| v2 `AuthInfo`의 `extra` 칸 이름과 형식 | 직원 ID를 넘기는 방법이 달라진다 | SDK 타입 정의를 본다 |
| simda.kr와 www 사이 리디렉트 | POST가 3xx를 받으면 연결이 실패한다. resource도 사용자가 넣은 URL과 정확히 같아야 한다 | `curl -I`로 본다(구현 단계) |
| ERP 로그인 화면이 돌아올 주소를 받는지 | 동의 흐름에 필요하다 | 클라이언트 코드를 확인한다 |
| `erp_activity`의 entity·action에 DB CHECK 제약이 있는지 | `mcp` 값을 넣을 때 이전 SQL이 필요한지 정한다 | Supabase 스키마를 본다 |
| Claude가 HTTP 429를 어떻게 처리하는지 | 요청 한도 응답 방식을 정한다 | 시험한다 |
| claude.ai 커넥터를 Claude Code에서 쓸 때 요청이 어디서 나가는지 | IP 제한을 할지 판단한다 | 접근 로그를 본다 |
| Claude Code의 "Clear authentication"이 폐기 엔드포인트를 부르는지 | RFC 7009 엔드포인트가 필요한지 정한다 | 시험한다 |
| `@modelcontextprotocol/express` 2.0.2의 `expectedResource` 전달 | 어댑터를 쓸 때만 해당 | 직접 검사하면 해당 없음 |
| 대표의 Claude 플랜과 Vercel 플랜 | 설정 단계, Firewall 사용 여부 | 사용자에게 확인한다 |
| SDK가 `tools/list`의 `ttlMs`·`cacheScope`를 채우는지 | 2026판 필수 칸이다 | 구현할 때 응답을 본다 |

## 7. 출처

**MCP 사양 (2026-07-28)**

- 변경 기록: https://modelcontextprotocol.io/specification/2026-07-28/changelog
- Streamable HTTP: https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http
- Authorization: https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization
- Authorization Server Discovery: https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/authorization-server-discovery
- Client Registration: https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration
- Security Considerations: https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations
- Tools: https://modelcontextprotocol.io/specification/2026-07-28/server/tools
- Security Best Practices: https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices
- 원문 저장소: https://github.com/modelcontextprotocol/modelcontextprotocol/tree/main/docs/specification/2026-07-28

**TypeScript SDK**

- Packages: https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/get-started/packages.md
- Protocol versions: https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/protocol-versions.md
- Serve over HTTP: https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/serving/http.md
- Serve with Express: https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/serving/express.md
- Require authorization: https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/serving/authorization.md
- Legacy clients: https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/serving/legacy-clients.md
- Tools: https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/servers/tools.md
- Schema libraries: https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/advanced/schema-libraries.md
- v2 이전의 패키지·런타임 참고: https://github.com/modelcontextprotocol/typescript-sdk/blob/main/skills/mcp-typescript-sdk-upgrade-to-v2/references/packaging-runtime.md
- v1.x README: https://github.com/modelcontextprotocol/typescript-sdk/blob/v1.x/README.md
- npm: https://www.npmjs.com/package/@modelcontextprotocol/server, https://www.npmjs.com/package/@modelcontextprotocol/node, https://www.npmjs.com/package/@modelcontextprotocol/express, https://www.npmjs.com/package/@modelcontextprotocol/sdk

**Anthropic**

- Getting started with custom connectors using remote MCP: https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp
- Build an MCP server for Claude: https://claude.com/docs/connectors/building
- Authentication for connectors: https://claude.com/docs/connectors/building/authentication
- Lazy authentication: https://claude.com/docs/connectors/building/lazy-authentication
- Connector pre-submission checklist: https://claude.com/docs/connectors/building/review-criteria
- Add a connector that isn't in the directory: https://claude.com/docs/connectors/custom/add-unlisted
- Claude Code MCP: https://code.claude.com/docs/en/mcp
- Claude Code CIMD: https://claude.ai/oauth/claude-code-client-metadata
- Anthropic IP 주소: https://platform.claude.com/docs/en/api/ip-addresses

**Vercel**

- Functions limitations: https://vercel.com/docs/functions/limitations
- Configuring max duration: https://vercel.com/docs/functions/configuring-functions/duration
