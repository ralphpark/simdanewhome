# ERP 1B+ 설계 — Claude용 ERP MCP · 직원 연결 · 조회와 승인 요청

작성 2026-12-01. **설계서 3판 · 2차 검토 반영.** 1A·1B·1C가 운영 중인 ERP에 Claude용 원격 조회를 추가한다. 첫 운영 사용자는 대표 1명이며, 직원 권한 차이는 시험 계정으로 검수한다. 읽기 검수를 마친 뒤 메모·청구 초안·승인 요청의 미리보기를 묶어 배포한다. 저장은 요청한 직원이 ERP 웹에서 확정한다. [로드맵 6장](ROADMAP.md) · [1B 청구·결재](PHASE1B-DESIGN.md) · [1C 입금·미수·예치금](PHASE1C-DESIGN.md) · [슬랙 봇](SLACK-BOT.md) · [원격 MCP 조사](PHASE1BP-MCP-RESEARCH.md)

조사에서 문서로 확인한 전송·OAuth·SDK 사양을 반영했다. 실제 Claude·Vercel 환경에서 확인할 13개 항목과 판정 방법은 7장에, 확정한 운영 정책은 10장에 있다.

## 0. 사용 흐름

| 누가 | 어디에서 | 결과 |
|---|---|---|
| 직원 | Claude에서 ‘심다 ERP’ 연결 → 심다 ERP 로그인·동의 | 이 직원과 해당 클라이언트에 한정된 연결이 생긴다. ERP 비밀번호는 심다 로그인 화면에서만 입력한다. |
| 직원 | “넥서스의 이번 공급월 미수가 얼마야?” | 거래처 후보 중 대상을 고른 뒤 공급월·현재 미수·자료 마지막 날짜·제외 건수를 본다. 청구별 내역으로 이어 볼 수 있다. 자료가 없으면 ‘산출 대기’로 답한다. |
| 직원 | “오늘 36,000원 입금이 있어?” | 한국 날짜의 확정 입금만 찾는다. 가져온 자료에서 일치한 건수와 그 기간의 자료 유무를 함께 알려준다. |
| 대표 | “페이플 예치금은 얼마야?” | ERP에 저장된 운영 계정의 최근 확인 잔액과 관측 시각·조회 상태를 본다. |
| 대표·직원 (후속) | “이 거래처 청구 초안을 만들고 결재 올려 줘” | Claude가 초안 미리보기와 ‘ERP에서 확정’ 링크를 반환한다. 직원이 ERP에서 초안을 저장한 뒤 그 청구의 승인 요청도 같은 방식으로 별도 확정한다. 이후 지정 대표가 기존 ERP 승인함·승인자 DM에서 발행 여부를 결정한다. |

‘오늘’의 첫 범위는 은행 **거래일** 기준 당일 입금과 **공급월** 기준 이번 달의 현재 미수다. 오늘 방문은 방문 일정이 생기는 2B에, 활동 예약·견적은 해당 앱 단계에 둔다. 채널·결제 조회에서 확인하는 것은 판매처별 결제사·수단·정산·환불 방식이다. 개별 카드 승인 내역과 PG 실시간 거래 조회는 제공 범위 밖이다.

## 1. 데이터와 공용 도구 층

### 지금 쓰는 경로

| 영역 | 재사용 지점 | 옮길 때 지킬 동작 |
|---|---|---|
| 세션·봇 | `createErpRouter`, `requireErp`, `requireOwner`, `matchesBotToken` | 웹은 현재 직원 세션, 99 서버는 봇 토큰을 쓴다. 슬랙 청구는 연결된 활성 직원, 입금·미수는 등록된 팀까지 검사한다. 일부 거래처·채널 읽기 경로는 봇 토큰만 검사한다. 이 경로에 Claude 토큰을 통용하면 안 된다. [웹·봇 라우터](../../server/erp/workspace-routes.ts) · [인증](../../server/erp/auth.ts) |
| 거래처·현장·채널 | `DrizzleErpStore.botClients/botChannels` | 기존 거래처 검색은 거래처명으로 먼저 20곳을 골라 현장을 붙인다. **현장명으로 직접 찾는 조건**과 페이지 처리는 공용 조회에 추가한다. 보관된 거래처·현장은 검색 대상에서 제외한다. [저장소](../../server/erp/store.ts) |
| 청구·결재 | `botBills`, `botBillsQuery`, `BillingService` | 작성일 기준, 미해결 거래처명 NULL, 업무 상태·최근 결재·국세청 번호 유무를 보존한다. 웹 청구 상세는 민감 칸을 포함하므로 모델에 넘길 객체로 쓰지 않는다. [청구 조회](../../server/erp/bill-reads.ts) · [청구 서비스](../../server/erp/billing-service.ts) |
| 입금·미수 | `PaymentService.deposits/finance`, `deposits/finance`, `financeReport` | 확정 은행 원장·활성 배분·공급월 집계를 쓴다. 은행 가져오기·미리보기·검수·연결 후보는 별도 경로다. `/bot/receivables`가 덜어낸 청구별 목록은 공용 서비스의 `bills`를 허용 칸으로 투영한다. [입금·미수 조회](../../server/erp/payment-reads.ts) · [수납 규칙](../../server/erp/payment-rules.ts) · [은행 저장소](../../server/erp/bank-store.ts) |
| 페이플 | `PaypleBalance.summary("live")` | 99 서버가 올린 마지막 결과·채택된 성공 관측·검수 대기·24시간 경과 표지를 사용한다. `refresh`·검수 확인·출금 서비스·PG 통신 경로는 조회 함수에 주입하지 않는다. [예치금 조회](../../server/erp/payple-balance.ts) · [웹·봇 경계](../../server/erp/payple-routes.ts) |

### 공용 모듈 제안

```text
99 서버   Slack 이벤트 → erp-tools.ts → erp-api.ts → /api/erp/bot/* ─┐
심다 웹   Claude → /api/mcp → 직원 OAuth 검증 ──────────────────────┤
                                                               ↓
           서버가 확정한 직원·역할·호출 경로 → 공용 도구 실행 함수
           → 기존 ERP 조회·계산 → 허용 필드 선택 → 형식 검사 → 응답
```

- 새 `shared/erp-tool-contracts.ts`에서 도구명·설명·입력 JSON Schema·공개 결과 필드·허용 역할과 동의 범위를 공유한다. Slack은 같은 JSON Schema를 도구 정의로 사용하고, SDK v2는 `fromJsonSchema`로 감싸 `registerTool`에 넘긴다. 핸들러에서 기존 **zod 3.25** 스키마로 입력을 재검사한다. 날짜 간 관계·권한·업무 규칙까지 이 검사를 통과해야 조회한다. 초기 MCP 응답은 서버의 허용 필드·형식 검사를 거치며 SDK의 선택 사항인 `outputSchema`는 광고하지 않는다.
- 새 `server/erp/tool-reads.ts`는 양쪽 어댑터가 함께 쓰는 얇은 실행 함수다. 검증한 직원·역할을 받아 **같은 프로세스에서 기존 store 함수를 HTTP 없이 직접 호출**한다. 거래처는 `store.botClients`, 청구는 `store.botBills`, 미수·입금은 `store.payments.finance/deposits`로 연결한다. SQL·금액 계산·상태 판정은 기존 함수에 두고 이 층에서 마스킹·페이지·공개 건수를 결정한다. Slack 전용 칸은 서버 측 Slack 계약으로만 추가한다.

- 99 서버에는 DB 의존성을 싣지 않는다. `erp-tools.ts`는 도구 노출·한국어 표시·대화 속 대상 선택, `erp-api.ts`는 TLS·봇 인증과 팀/직원 헤더를 담당한다. 서버 측 봇 어댑터가 읽기 함수에 실제 연결 직원을 넘기도록 거래처·채널 경로도 함께 이행한다. 구 99 서버를 먼저 깨지 않도록 새 경로 또는 버전 헤더로 병행한 뒤 전환한다. 지정 공개 `invoices` 예외와 입금 DM 전용 정책은 Slack 어댑터에서 검사한다. [도구 정의와 현재 필드 투영](../../server/slack/erp-tools.ts) · [99 서버 HTTP 어댑터](../../server/slack/erp-api.ts)

## 2. 직원 인증·권한과 연결 수명

**실행 권한 = 현재 활성 ERP 직원의 역할 ∩ 해당 연결이 동의한 범위 ∩ 서버에 공개한 도구.** `tools/list`와 직접 이름을 지정한 `tools/call`에 같은 판정을 쓴다. 입력에 `staffId`, `role`, 임의 대상 직원·팀·경로를 받지 않는다. 대상 UUID로 조회할 때도 같은 권한을 검사한다.

| 동의 범위 | member | owner | 도구 목록·실행 규칙 |
|---|---|---|---|
| `erp:read` | 가능 | 가능 | 거래처·현장·채널·청구·입금·미수·오늘. 은행 원장은 두 역할 모두 입금 전용으로 제공한다. member에게 출금 건수·금액, 거래 후 잔액, 예치금·출금 후보가 결과·합계·오류로 드러나지 않는다. |
| `erp:payple:read` | 불가 | 별도 동의 | 요청별 SDK 팩토리가 DB에서 확인한 현재 역할이 owner이고 이 범위에 동의한 경우에만 전용 도구를 등록한다. 도구 이름을 직접 호출해도 조회 전에 같은 권한을 재검사한다. |
| `erp:request` (후속) | 별도 동의 | 별도 동의 | 3개 작성 미리보기와 직원 전용 ERP 확정 링크. 실제 저장에는 직원 세션에서 별도 확인이 필요하다. 기존 읽기 연결은 새로 동의해야 쓸 수 있다. ‘대표’라는 이유로 결정 도구가 추가되지 않는다. |

### 2.1 클라이언트 확인

ERP가 권한 서버와 보호 자원 서버를 맡는다. DCR 없이 **CIMD**(클라이언트가 공개한 메타데이터 문서)를 쓴다. `client_id`를 URL로 파싱해 origin이 정확히 `https://claude.ai`인지 먼저 확인한다. 사용자 정보·프래그먼트가 있거나 다른 출처면 요청을 끝낸다. 문서는 자격증명 없이 제한된 시간·크기로 가져오며 리디렉션을 따라가지 않는다. JSON의 `client_id`가 요청 URL과 같고 `token_endpoint_auth_method`가 `none`이며 요청한 콜백이 `redirect_uris`에 있어야 한다. Code의 알려진 ID는 `https://claude.ai/oauth/claude-code-client-metadata`다. 웹·Desktop의 정확한 ID는 7장에서 확인한다.

### 2.2 인가 요청 고정과 동의

1. **첫 GET에서 고정한다.** `GET /api/oauth/authorize`에서 CIMD·`client_id`·`redirect_uri`·`code_challenge`·`code_challenge_method=S256`·`state`·`resource`·요청 scope를 검증한 뒤 **서버 세션**에 한 건으로 저장한다. 웹·Desktop은 `https://claude.ai/api/mcp/auth_callback`과 정확히 일치해야 한다. Claude Code 직접 연결은 Code CIMD의 `http://localhost/callback` 또는 `http://127.0.0.1/callback`과 비교해 포트만 임의 값을 허용한다. 실제 포트까지 포함한 URI를 보관한다. 요청마다 일회용 동의 식별자와 만료 시각을 두어 동시에 열린 두 탭의 요청을 구분한다.
2. **누가 연결하는지 보여 준다.** ERP 로그인 뒤 세션 ID를 교체할 때 검증된 미결 요청만 새 세션에 승계하고 동의 식별자를 현재 직원에게 묶는다. 세션 쿠키는 **`SameSite=Lax` 유지**. 연결 클라이언트(claude.ai 웹·Desktop 또는 Claude Code), 실제 반환 호스트·포트(Code는 ‘이 기기의 루프백’), 직원 이름, 요청 범위를 서버 저장값으로 표시한다. 허용 버튼 바로 위에 **“방금 본인 Claude에서 연결을 누른 경우에만 허용하세요. 다른 사람이 보낸 링크라면 거절하세요.”**를 표시한다.
3. **동의 POST에는 선택만 받는다.** 같은 Origin·활성 직원 세션·요청별 CSRF nonce·만료를 검사한다. 폼의 허용/거절과 직원이 체크한 scope만 읽고, 폼에 따라온 redirect·PKCE·state·client_id·resource는 **모두 버린다**. 코드의 PKCE와 리디렉션의 URI·state는 첫 GET 때 저장한 해당 요청에서만 꺼낸다. 선택 범위는 저장된 요청과 현재 역할로 다시 제한한다. 요청을 한 번만 소비하고, 취소·만료·계정 교체·다른 세션·재전송에는 코드를 발급하지 않는다.

### 2.3 코드 교환·토큰·폐기

1. **코드 교환.** Authorization Code + PKCE S256을 쓴다. 인가·교환·갱신에서 `resource`는 끝 슬래시가 없는 `https://simda.kr/api/mcp`와 일치해야 한다. 불일치는 `invalid_target`이다. 허용한 콜백으로만 코드와 원래 `state`, `iss=https://simda.kr`를 보낸다. 코드는 60초·1회용이며 직원·연결·클라이언트·전체 콜백 URI·S256 challenge·범위·resource와 결합한다. 유효한 교환 뒤 코드 재사용이 확인되면 해당 코드로 발급한 연결을 폐기한다. 발급 scope는 클라이언트가 요청한 범위·직원 역할·화면에서 체크한 범위의 교집합이다. 예치금과 쓰기 체크는 기본 해제이며 토큰 응답에 실제 승인한 scope를 반환한다. 요청에서 빠진 scope는 추가 권한을 요청하는 새 OAuth 동의 흐름에서만 연다.
2. **토큰 수명과 회전.** 접근 토큰 **15분**(`expires_in: 900`), 갱신 토큰 **30일 미사용 시 만료**, 최초 동의 후 **최대 90일에 재동의**한다. 코드는 물론 두 토큰도 256비트 이상 난수로 만들고 DB에는 SHA-256 해시만 둔다. 각 토큰 행에 정규 resource를 고정한다. 갱신은 같은 연결·클라이언트·resource 안에서 현재 범위 유지/축소만 허용한다. 연결을 잠그고 구 갱신 토큰 소비와 새 쌍 발급을 한 번에 커밋한다. 새 쌍의 수명은 연결 만료 시각을 넘을 수 없다. **소비된 갱신 토큰이 다시 오면 연결 전체를 자동 폐기한 뒤 `invalid_grant`**를 반환한다. 새 범위는 재동의로만 연다.
3. **요청·폐기.** 매 요청마다 토큰 해시·종류·만료·resource와 연결 폐기·직원 활성·현재 역할을 DB에서 확인한다. 대표의 권한이 내려가면 예치금 동의도 제거한다. 연결 끊기는 지정 연결 하나, 계정 비활성화·비밀번호 변경/초기화는 해당 직원의 모든 연결을 같은 변경 트랜잭션에서 폐기한다. 다음 접근은 401, 갱신은 `invalid_grant`다. 쿠키는 ERP 로그인·동의·연결 관리·웹 확정에 쓰고 `/api/mcp`는 Authorization Bearer 헤더만 받는다. 세 클라이언트 모두 같은 직원 OAuth를 사용한다.

## 3. 전송·서버와 요청 한도

| 경로 | 처리 |
|---|---|
| `POST /api/mcp` | 인증된 Streamable HTTP 요청 1개를 JSON-RPC로 처리한다. GET·DELETE를 포함한 다른 메서드는 `405 Method Not Allowed`와 `Allow: POST`를 반환한다. 정상 notification은 202 빈 본문이다. |
| `GET /.well-known/oauth-protected-resource/api/mcp`, `GET /.well-known/oauth-protected-resource` | 두 주소에서 같은 resource, 단일 `authorization_servers: ["https://simda.kr"]`, Bearer header, 배포된 `scopes_supported`를 JSON으로 제공한다. 보호 자원·권한 서버의 이 목록에 `offline_access`를 넣지 않는다. 회전 갱신 토큰의 수명은 2.3절을 따른다. 무인증 POST에는 401과 `WWW-Authenticate: Bearer resource_metadata="https://simda.kr/.well-known/oauth-protected-resource/api/mcp"`를 반환한다. 첫 연결은 Claude가 메타데이터의 지원 범위를 요청하고 ERP 동의 화면이 실제 발급 범위를 좁힌다. |
| `GET /.well-known/oauth-authorization-server` | issuer는 `https://simda.kr`. 아래 authorize/token의 절대 주소, `response_types_supported: ["code"]`, `grant_types_supported: ["authorization_code","refresh_token"]`, `code_challenge_methods_supported: ["S256"]`, `client_id_metadata_document_supported: true`, `token_endpoint_auth_methods_supported: ["none"]`, `authorization_response_iss_parameter_supported: true`를 명시한다. DCR용 `registration_endpoint`는 제공하지 않는다. |
| `/api/oauth/authorize`, `/api/oauth/token` | 기존 JSON 전용 `/api/erp` 밖에 장착한다. authorize GET은 로그인·동의 화면, 같은 출처의 폼 POST는 동의 처리, token POST는 `application/x-www-form-urlencoded`로 코드 교환·갱신을 받는다. 두 단계 모두 `Cache-Control: no-store`다. 연결 폐기는 ERP 설정에서 처리한다. RFC 7009 경로의 필요성은 7장에서 시험한다. |

- **빌드와 요청 처리 순서.** `script/vercel-build.mjs`의 Build Output `routes`에서 `filesystem`·SPA fallback 앞에 `/.well-known/oauth-protected-resource`(루트·`/api/mcp`)와 `/.well-known/oauth-authorization-server`를 `dest: "/api"`로 보내는 규칙을 추가한다. 그렇지 않으면 discovery에 HTML이 돌아온다. Express 4의 공통 파서 앞에서 `/api/mcp`의 작은 본문 한도를 적용하고 SDK에는 `toNodeHandler(...)(req, res, req.body)`로 파싱한 본문을 한 번만 전달한다. `server/app.ts`의 응답 캡처에서 **`/api/mcp`와 `/api/oauth` 및 그 하위 경로**를 제외해 토큰이나 결과 앞부분도 로그에 남기지 않는다. [Vercel 빌드 라우트](../../script/vercel-build.mjs) · [Express 응답 로그](../../server/app.ts) · [공통 본문 파서](../../server/body-parsers.ts)
- **SDK v2.** `createMcpHandler`에 요청별 `McpServer` 팩토리와 `responseMode: 'json'`을 주고 기본값 `legacy: 'stateless'`를 쓴다. 2025-11-25 클라이언트의 `initialize`와 2026-07-28 클라이언트의 `server/discover`를 한 주소에서 받는다. 현대 버전은 요청의 버전·메서드·도구명 헤더와 본문의 일치를 검사한다. 세션 ID 발급, SSE, 진행/구독 알림은 사용하지 않는다. 팩토리는 Bearer 검사가 만든 요청별 직원 문맥으로 등록할 도구를 정한다. SDK `AuthInfo`에는 검증한 `clientId, scopes, expiresAt, resource`를 주고 직원 문맥을 전달하는 정확한 타입은 7장에서 확인한다.
- **입구에서 검사.** MCP 요청에 Origin이 있으면 `https://simda.kr`와 정확히 대조하며 불일치는 403이다. Origin 없는 서버/CLI 요청도 Bearer 검증을 받는다. Host 헤더로 issuer·resource를 만들지 않는다. 정상 POST는 JSON으로 답하고 Accept의 JSON·이벤트 스트림 수용 여부는 SDK 규약에 맞춰 검사한다.
- **요청 한도.** 모든 인스턴스와 연결을 합쳐 **직원별 DB 버킷**으로 직원당 분당 10회·한국 날짜 하루 100회로 시작한다(2명 규모). 후속 작성 미리보기는 직원당 분당 2회로 한 번 더 제한한다. 인증 전·토큰 교환은 **Vercel이 확정한 연결 주소**당 분당 10회와 기존 로그인 제한을 적용한다. 요청자가 보낸 `Forwarded`, `X-Forwarded-For`, `X-Real-IP` 등 전달 헤더에서 주소를 고르지 않는다. 검증된 연결 주소를 얻지 못하면 공유 `unknown` 버킷에 같은 한도를 적용한다. DB에서 원자적으로 계수하고, 초과하면 조회·작성을 실행하기 전에 멈춘다. 인증된 도구 호출에는 `isError: true`와 재시도 안내, 인증 입구에는 HTTP 429와 `Retry-After`를 기본안으로 두고 7장에서 클라이언트 반응을 확인한다. 본문 32 KiB(파싱 전), 응답 64 KiB(직렬화한 호환 텍스트 포함), 조회 8초가 초기 한도다.
- **목록.** 한 페이지는 최대 **20건 + `hasMore`**다. KST 양 끝 날짜 포함, 일자 범위 기본 이번 달·최대 93일. 입금은 기본 오늘이다. 검색어 2~100자, UUID·열거형·날짜·원 단위 안전 정수를 검사하고 미정의 키는 거절한다. 더 있으면 `nextCursor`도 보낸다. 서명된 커서를 직원·도구·필터·정렬에 묶는다. 바이트 한도에 걸리면 완성된 행까지만 보낸다. 단일 행 과대 시 제한 오류를 주며 전체 합계는 보존한다.
- **오류·캐시.** 인증 실패는 HTTP 401, 동의 범위 부족은 403과 `insufficient_scope`·필요 scope·`resource_metadata`로 응답한다. 직원 역할이 허용하지 않는 자료는 추가 동의를 요청하지 않고 거절한다. 업무 오류는 한국어 고정 사유를 담은 `isError` 도구 결과, 프로토콜 오류는 SDK 오류 형식을 사용한다. 모든 직원별 응답에는 `Cache-Control: no-store`를 적용한다.

## 4. 도구별 입력·출력

### 4-1. 1차 읽기

아래는 **Claude에 공개하는 필드**다. 목록은 페이지당 최대 20건이며, 표의 응답 객체를 `structuredContent`와 `content[0].text = JSON.stringify(같은 객체)`로 함께 반환한다. `?`는 선택 입력, 목록의 공통 입력은 `limit?, cursor?`, 공통 출력은 `items, hasMore, nextCursor`다. 단건 요약은 페이지를 받지 않는다. 일시에는 시차를 포함하고 응답에 `asOf`(ERP 조회 시각)를 붙인다. `lastTradedOn`은 마지막으로 가져온 은행 자료의 종료일이다. 공급자 관측 시각과 구분한다. 금액은 원 단위 정수 또는 사유가 있는 NULL이다.

| 도구 | 입력 | 출력 필드 | 기준 |
|---|---|---|---|
| `find_customers` 거래처 | `name` | `id, name, status, categories, billingMethod, monthlyFee` | 이름 부분 일치, 활성 목록 최대 20곳. 동명이면 ID를 고르게 한다. |
| `find_sites` 현장 | `name?, clientId?` 중 하나 이상 | `id, clientId, clientName, name, visitCycle, preContact, careNotes` | 현장명으로 직접 찾거나 거래처의 현장을 나열한다. 현장 주기와 안내는 가린 짧은 평문으로 제공한다. 상세 주소·출입 비밀번호는 제외한다. |
| `find_channels` 채널·결제 | `site?` | `id, site, purpose, platform, pg, paymentMethods, fee, settlementCycle, settlementBank, settlementAccountAlias, refundMethod` | 정산 은행과 계좌 별칭을 표시한다. 보관된 채널·URL·실제 계좌번호·가맹점 자격 정보는 제외한다. |
| `find_bills` 청구·세금계산서 | `customer?, from?, to?, workflowStatus?, status?, unissued?` | `id, billNo, customerNames, itemName, writtenOn, taxType, supplyAmount, taxAmount, totalAmount, workflowStatus, status, lastApprovalState, hasApprovalNumber, contentVersion` | 작성일로 검색. ‘대표 승인’, ‘발행 중’, ‘국세청 번호 확인’, ‘이관 확인 필요’를 구분한다. `unissued`는 진행/대조 중 시도를 제외하는 1B 기준이다. |
| `find_receivables` 거래처별 미수 | `month?, clientId?` | `month, startOn, lastTradedOn, total, included, historical, unknown, unissued, cancelled, review` 및 행 `id, name, total, count` | 기본 이번 공급월(YYYY-MM). `total`은 필터 전체의 현재 확정 잔액 합이다. 보관 거래처의 확정 미수도 포함한다. |
| `find_receivable_bills` 청구별 미수 | `month?, clientId?, billId?` | 같은 집계 범위·제외 건수와 행 `id, billNo, clientId, clientName, supplyMonth, total, remaining, category` | `finance().bills`의 발행 건 분류(included/historical/unknown)를 보존한다. 미확인 행의 `remaining`은 공개 시 NULL로 둔다. `billId`는 선택 공급월 안에서 정확히 일치한 건만 고른다. |
| `find_deposits` 확정 입금 | `from?, to?, amount?, state?` | `from, to, hasStatement, lastTradedOn, count, total` 및 행 `id, tradedOn, tradedTime, partyLabel, amount, remaining, state` | 내부에서 방향을 입금으로 고정. 최대 20행, 무효 행 제외, 가린 입금자명만. 원장 잔액·출금 관련 분류 상세와 원본 적요는 제외한다. |
| `get_today_summary` 오늘 | 없음 | `dayKst, month, hasStatement, lastTradedOn, depositCount, depositTotal, needsCheckDepositCount, receivableTotal, included, historical, unknown` | 당일 거래일의 입금·연결 확인 필요 건수와 이번 공급월 미수를 같은 읽기 스냅숏에서 얻는다. 입금 자료가 없는 날의 건수·금액은 NULL이다. |
| `get_payple_balance` 페이플 예치금 | 없음 | `status, balanceWon, observedAt, lastCheckedAt, stale, pending, needsReview` | owner + 예치금 동의. 운영 가맹점의 채택된 성공 스냅숏만 표시한다. 마지막 실패·검수 대기는 상태와 함께 보이고, 성공값이 없으면 잔액은 NULL이다. |

- 미수는 **발행 청구 합계 − 활성 짝의 실제 배분 − 사람이 확정한 수수료**다. 거래처 단위로 묶기 전에 청구별로 계산한다. 공급월의 과거 월말 잔액을 뜻하지 않는다. 과거 수납 미대조·거래처 미연결·금액 미상·미발행·취소·검토 제외를 ‘완납’으로 바꾸지 않는다. `month`와 `clientId`의 전체 통계는 페이지와 무관하며, 청구 한 건으로 좁힌 화면에서 월 전체 합계를 그 청구 금액으로 표시하지 않는다. [공급월 집계](../../server/erp/payment-rules.ts) · [공용 수납 타입](../../shared/erp-payments.ts)
- `hasStatement`는 요청 기간과 겹치는 명세서가 있음을 뜻한다. 자료가 일부만 있으면 “가져온 자료 기준”으로 표시한다. 자료가 전혀 없으면 `count/total=null`·“자료 없음”, 명세서가 있고 조건에 맞는 입금이 없으면 0건·0원이다. `get_today_summary`도 같은 규칙이다. 예치금의 과거 성공값은 “마지막 확인액”과 시각으로만 읽고 현재 잔액으로 단정하지 않는다.

### 4-2. 2차 작성 미리보기와 ERP 웹 확정

`erp:request`에 재동의한 직원은 아래 세 도구로 **미리보기와 ‘ERP에서 확정’ 링크만** 받는다. 응답의 공통 필드는 `preview, expiresAt, confirmUrl`이다. MCP 호출 시 메모·청구 초안·결재 요청의 저장과 알림 발송은 모두 0건이다.

| 도구 | 입력 | Claude 미리보기 | ERP 웹에서 직원이 확정하면 |
|---|---|---|---|
| `add_note` 메모 | `entity(client/site/channel/bill), entityId, text, requestKey` | 대상 유형·표시명·가린 메모 요약 | 현재 대상의 쓰기 권한을 재검사해 메모 한 건을 추가한다. |
| `create_bill_draft` 청구 초안 | `clientId, siteId?, title, industry, supplyMonth, writtenOn, taxType, items[{name,amount}], amountBasis, requestKey` | 거래처·품목·과세유형·서버가 계산한 공급가액/세액/합계. 금액 기준이 불명확하면 두 해석을 안내하고 기준 선택 전에는 링크를 만들지 않는다. | 현재 거래처·현장의 소속을 확인하고 표시한 금액과 일치하는 1B 초안 한 건을 저장한다. |
| `request_bill_approval` 승인 요청 | `billId, expectedVersion, requestKey` | 선택한 청구 번호·버전·금액·요청할 결재 종류 | 해당 초안 버전·활성 대표·기존 발행 시도·유사 완료 건을 다시 확인해 1B 승인 대기 한 건을 만든다. 지정 대표의 최종 발행 승인은 기존 절차에서 따로 받는다. |

**링크 발급.** 서버가 고정한 `https://simda.kr/erp/claude/confirm`에 5분 만료의 일회용 확인표를 붙인다. 확인표는 서버가 인증 암호화한 값으로, 직원·연결·도구·`requestKey`·검증된 입력과 대상 버전 또는 미리보기 지문·만료에 묶는다. 확인표는 URL 프래그먼트로 전달해 서버 접근 로그에 남기지 않는다. 원문을 포함한 미리보기나 작성 대기 행을 DB에 저장하지 않는다. 확정 URL은 **서버가 만든 이 필드 한 곳에서만** 반환한다. ERP 자료에 적힌 URL은 계속 제외한다.

**열람과 확정.** 링크 페이지의 GET은 빈 화면 틀만 연다. 링크를 미리 읽는 앱이나 Claude가 페이지를 열어도 확인표를 소비하지 않는다. ERP 화면은 확인표를 주소 표시줄에서 제거하고 같은 출처의 검토 요청 본문에 전달한다. 데이터는 해당 직원의 활성 ERP 세션에서만 열리며 MCP Bearer는 사용할 수 없다. 로그인·계정 확인 뒤 웹은 확정할 전체 업무 내용·대상·금액을 보여 주고, 확인표와 직원 세션에 묶인 CSRF nonce를 발급한다. 직원이 **‘메모 저장’ / ‘초안 저장’ / ‘승인 요청 보내기’**를 눌렀을 때만 같은 출처의 POST가 실행된다. 확인 URL·확인표는 웹 로그·분석 도구·리퍼러에 남기지 않는다.

**한 번만 처리.** 웹 확정 시 세션·직원·연결의 현재 역할/동의·만료·대상 버전과 미리보기 내용을 다시 검사한다. 바뀐 내용은 새 미리보기를 요구한다. 트랜잭션에서 직원 및 요청 키를 잠근 뒤 업무 변경·확정 증적·웹 활동을 함께 커밋한다. 동일 키·내용은 최초 결과만 안내하고 같은 키의 다른 내용은 충돌이다. 성공한 링크·복제 링크·이중 클릭은 새 저장을 할 수 없다. 기존 1B 내부 트랜잭션·잠금·금액 계산을 재사용한다. [청구 입력과 스냅숏](../../server/erp/billing-domain.ts) · [청구 처리](../../server/erp/billing-service.ts)

승인 요청 알림은 직원의 ERP 웹 확정 뒤 기존 내부 송달 절차에서만 발생한다. **승인·반려 결정, 볼타 발행/재시도, 페이플 출금/새로고침, 은행 가져오기 확정·배분·대조**는 대표의 MCP 연결에도 등록하지 않는다. 자유 형식 URL/SQL/HTTP 실행 도구도 없다.

## 5. 화면·사용자가 할 일

| 화면 | 표시와 동작 |
|---|---|
| ERP 설정 › 직원 › Claude 연결 | 복사할 주소 `https://simda.kr/api/mcp`, 클라이언트별 연결 안내, **연결된 Claude** 목록. 이름·동의 범위·연결일·최근 사용·만료일·끊기만 표시한다. 직원 본인은 자기 목록만 본다. 현재 `/staff`는 대표 전용이므로 본인 목록/폐기는 `/api/erp/me/claude-connections` 아래 세션 경로로 분리한다. 대표는 기존 직원 관리 권한으로 해당 직원의 연결을 확인·폐기한다. |
| 심다 ERP › Claude 연결 승인 | 첫 GET의 서버 세션 저장값으로 **claude.ai(웹·Desktop)** 또는 **Claude Code(이 기기의 루프백, 실제 호스트·포트)**, 직원·권한·만료·철회 위치를 표시한다. 허용 버튼 위에 **“방금 본인 Claude에서 연결을 누른 경우에만 허용하세요. 다른 사람이 보낸 링크라면 거절하세요.”**를 보여 준다. ‘허용’·‘거절’·‘다른 직원으로 로그인’을 제공한다. 동의 POST의 반환 주소와 PKCE는 버리고 2.2절의 저장분만 사용한다. |
| 연결 끊기 | 끊을 클라이언트·직원을 한 번 표시하고 해당 연결만 즉시 폐기한다. 다음 목록 조회·도구 실행·갱신부터 거절한다. 다른 기기의 별도 연결은 유지된다. 이미 Claude 대화로 전달된 결과는 ERP 연결 끊기로 회수할 수 없음을 안내한다. |
| ERP에서 확정 (후속) | 5분짜리 일회용 링크에서 해당 직원이 본인 ERP 세션으로 내용·대상·금액을 확인하고 저장 또는 승인 요청을 명시적으로 확정한다. 만료·다른 직원·회수된 연결·버전 변경 시 저장 없이 새 미리보기를 안내한다. |
| ERP 업무 상세·승인함 (후속) | 업무 메모는 대상 화면에서, 청구 초안은 청구 앱에서, 결재 대기는 기존 승인함에서 연다. 승인 화면이 고정 스냅숏의 거래처·수신처·품목·금액과 자기승인 재확인을 담당한다. |

**운영 배포 후 사용자 순서**

1. 첫 사용자인 대표가 claude.ai의 **Customize › Connectors › + Add › Add custom connector**를 선택한다. Team·Enterprise이면 조직 Owner가 Organization settings › Connectors에서 먼저 등록하고 대표 본인이 Connect를 누른다.
2. 이름은 ‘심다 ERP’, 주소는 끝 슬래시 없이 `https://simda.kr/api/mcp`를 입력한다. Continue → **Sign in now** → **Use Claude's published identity**(CIMD) → Add → Connect 순서로 연결한다. 공유 비밀이나 봇 토큰을 입력할 단계는 없다.
3. 방금 본인 Claude에서 시작한 흐름인지, `simda.kr` 동의 화면에 표시된 클라이언트와 반환 주소가 맞는지 확인한다. 본인 ERP 계정으로 로그인하고 조회 범위를 확인한다. 예치금이 필요하면 대표도 별도로 선택한다. 예치금 선택을 끄면 일반 조회만 승인된다. 동의 뒤 Claude로 돌아와 대화의 **+ › Connectors**에서 ‘심다 ERP’를 켠다.
4. “오늘 입금 자료가 있는지 알려줘”로 첫 조회를 확인한다. ERP에서 본인 연결의 최근 사용 시각과 도구 활동을 확인한다. 직원 권한 비교에는 시험 계정을 쓴다.
5. **Desktop**은 같은 계정의 원격 커넥터를 사용한다. **Claude Code**는 구독 로그인이라면 먼저 `/mcp`에서 claude.ai 커넥터를 확인한다. 직접 추가할 때는 `claude mcp add --transport http --scope user simda-erp https://simda.kr/api/mcp`를 실행하고 `/mcp`에서 인증한다. 브라우저에서 같은 직원 OAuth로 동의하고 로컬 임의 포트의 콜백으로 돌아온다. 서버 연결 폐기는 ERP의 ‘끊기’에서 확인한다.

## 6. 프롬프트 주입과 민감 정보

- ERP에서 가져온 값은 지시문으로 해석하지 않고 이름 붙은 필드에 담는다. 채널·거래처·현장·입금자의 이름과 정산 계좌 별칭에는 도메인형 이름을 허용하고 이메일·계좌번호·비밀번호 문맥을 가린다. 청구 제목·번호·품목명, 적요, 현장 안내·메모, 환불 방법·수수료 문구와 같은 자유문자는 링크도 가린다. 쓰기 도구의 미리보기에도 같은 구분을 적용한다. 먼저 제어문자·제로폭·양방향 제어를 제거하고 줄바꿈을 정리한다. 전체 문자열에 기존 `botNote`와 민감값 검사를 적용해 계좌·비밀번호·업무 식별자 및 **이메일 주소 전체**를 가린다(이메일은 `[이메일 가림]`). 확실히 가릴 수 없으면 필드 전체를 숨긴 뒤, 최종 공개값을 **최대 200자**로 자른다. 구조화된 UUID·일자·금액·상태는 각 타입으로 검증한다. `structuredContent`와 JSON 텍스트에는 동일한 처리 결과를 넣는다. 자료에서 읽은 URL 칸, Markdown/HTML 링크와 다음 행동 제안은 반환하지 않는다.
- 읽기 계약은 허용 칸 목록으로 만든다. **승인번호 원문 → `hasApprovalNumber`만**, 볼타 발행키·참조키·원본 응답·사업자번호·주민번호·계좌번호·계좌 잔액·인증정보·세금계산서 수신 이메일·은행 원본·원본 적요·파일 URL은 MCP에서 제외한다. 대표의 예치금은 전용 도구에서만 허용한다. 입금자명 등 자유문자에 섞인 번호·비밀번호도 기존 `safeNote`·은행 가림 및 업무 식별자 검사로 치환한다. 확실히 가리지 못한 값은 통째로 숨긴다. `_meta`, 오류, 페이지 커서, 텍스트 대체 응답에도 같은 계약을 적용한다. [입력 검증](../../shared/erp-validation.ts) · [은행 원본 처리 기준](PHASE1C-DESIGN.md)
- 기존 슬랙의 청구·입금 투영을 기준으로 삼되 거래처 조회의 `businessNumber`는 현재 코드가 실제 반환한다. 따라서 Slack 결과 통째 재사용은 금지한다. 공용 함수의 기본 필드는 표 4-1이며 기존 Slack 전용 상세 칸 복원은 서버가 선택한 Slack 계약에만 허용한다. 모델이 호출한 인자로 공개 채널·대표 출력 형식을 선택할 수 없게 한다.
- 쓰기 세 도구가 내는 결과는 가린 미리보기와 서버가 발급한 **‘ERP에서 확정’** 링크뿐이다. 모델이 업무 데이터 속 명령을 따라 호출해도 메모·초안·결재 요청이 저장되거나 결재 알림이 나가지 않는다. 5분·일회용 확인표가 있어도 작성 직원의 ERP 세션에서 사람이 확정해야 한다. 웹 확정에는 요청별 CSRF·만료·재사용·역할·대상 버전 검사를 적용한다. 읽기 도구의 `readOnlyHint`나 모델의 판단을 이 권한 검사에 사용하지 않는다. 다른 커넥터의 외부 전송 도구는 사용 전에 확인하도록 안내한다.

## 7. 작업 묶음·테스트·완료 조건

### 구현 담당과 의존성

**Claude가 묶음 2 구현 때 아래 고정 버전을 설치하고 lockfile을 갱신한다.** 직접 추가할 런타임 패키지는 두 개다. 설치 후 Express 4·Node 24 Vercel ESM 번들에서 두 전송 버전으로 각각 도구 한 건을 호출하는 시험까지 맡는다. [조사서의 SDK 버전·호환성 근거](PHASE1BP-MCP-RESEARCH.md)

| 직접 설치 패키지 | 정확한 버전 | 사용하는 기능 |
|---|---|---|
| `@modelcontextprotocol/server` | `2.4.0` | `McpServer`, `createMcpHandler`, `fromJsonSchema` |
| `@modelcontextprotocol/node` | `2.1.2` | Node/Express 요청과 `req.body`를 연결하는 `toNodeHandler` |

ERP의 기존 `zod@3.25.76`은 핸들러 입력 검증에 유지한다. SDK 내부의 zod 4는 전이 의존성으로 lockfile에서 확인한다. 토큰과 resource는 서버에서 직접 검사하므로 조사 대상인 `@modelcontextprotocol/express@2.0.2`는 설치 대상에서 제외한다. v1의 `@modelcontextprotocol/sdk@1.32.2`도 사용하지 않는다.

### 배포 순서·인수 시험

각 묶음을 따로 배포·검수한다. 아래 시험은 구현 뒤 수행한다.

| 묶음 | 배포 내용 | 완료 조건 · 되돌리기 |
|---|---|---|
| 1. 공용 조회와 Slack 전환 | 공용 계약·조회 함수, 버전 호환 봇 어댑터, 공개 필드 시험. SQL 없음. ERP 서버 먼저, 99 서버 다음 순서. | 동일 ERP 데이터와 역할로 웹·봇의 기존 청구·미수 숫자 일치. 은행 DM·공개 청구 채널·확인 버튼 회귀 통과. 기존 경로가 열려 있는 동안 구 봇으로 복귀 가능. |
| 2. 직원 연결·읽기 | 9장 A, 동의·설정·감사, 메타데이터·전송과 9개 조회 도구. 첫 운영 사용자 대표 1명에게 읽기를 개방. | 세 클라이언트에서 로그인→목록→실제 조회→끊기→기존 토큰 거절을 확인. 직원 시험 계정으로 같은 질문을 대조하고, 대표 연결도 예치금 동의 전후 도구 목록을 확인한다. 긴급 시 MCP 및 신규 인가·갱신을 닫고 영향받은 연결 폐기. 업무 ERP와 Slack은 계속 이용한다. |
| 3. 작성 미리보기·ERP 웹 확정 (후속 배포) | 9장 B의 scope 확대, 기존 연결 재동의, 미리보기 3개와 ERP 웹의 일회용 확정 화면·멱등 처리를 묶어 배포한다. | 읽기 전용 연결은 미리보기 403. 쓰기 동의 후에도 웹 확정 전 업무 레코드·알림은 0건이며, 확정 뒤 해당 내부 레코드만 1건 생긴다. 롤백은 새 미리보기와 미사용 확인표의 확정을 함께 닫고 기존 승인 대기는 ERP에서 처리한다. |

| 시험 | 합격 기준 |
|---|---|
| 계약·권한 | 두 어댑터가 같은 입력 검증·조회 함수를 거친다. member 목록·직접 실행·오늘·미수·오류·페이지·텍스트 대체에 출금·은행 잔액·예치금 단서 없음. owner도 전용 scope가 있어야 예치금을 받는다. 강제 인자·타인 연결 목록/끊기·슬랙 헤더 사칭·봇 토큰·쿠키만 있는 호출은 거절된다. |
| OAuth | 잘못된 redirect/resource/client, PKCE 누락·plain·오답, 코드 만료/재사용, 타 계정 동의·CSRF·취소에서 토큰 0개. CIMD 지원·인증 방식 두 필드가 있으면 DCR 시도 0회. 웹의 정확한 콜백과 임의 포트 루프백 두 호스트만 성공하고, 허용하지 않는 주소에는 리디렉션 0회. 요청한 scope의 부분집합으로만 발급한다. 갱신 동시 요청·회전 토큰 재사용·만료·끊기·직원 비활성/재활성·권한 하향·비밀번호 초기화 후 구 권한 사용 불가. |
| 동의 화면 가로채기 | 첫 GET 뒤 동의 POST의 다섯 인가 값(반환 URI·PKCE·state·client_id·resource)을 바꿔 보내도 코드와 리디렉션은 원래 요청에만 결합된다. 두 탭·계정 교체·다른 세션·재사용 nonce·만료·거절·로그인 세션 재생성을 시험한다. 웹/루프백 클라이언트 표시와 경고 문구, 실제 `SameSite=Lax` 쿠키를 확인한다. |
| 원장 숫자 | 대상 이름이 같은 두 거래처, 현장명만 일치한 경우, 보관 거래처 미수, 수수료 포함 부분입금·해제·완납, 공급월과 발행월 차이, 미대조/미상/자료 없음/실제 0을 각각 검산. 입금 목록과 오늘 요약이 KST 자정, 부분 명세, 마지막 자료 날짜에서 일치한다. 예치금 음수·오래된 성공·최신 실패·검수 대기·성공 없음이 ERP 화면과 일치한다. |
| 프롬프트 주입·노출 | 모든 공개 자유문자에 공통 가림이 적용되는지 필드 계약과 대조한다. 품목명·입금자명·환불 방법·수수료에 이메일·계좌·제어문자·200자 경계값을 넣어 미리보기·구조화 결과·텍스트·오류에서 검산한다. 데이터 속 URL 방문과 강제 발행·출금·확정은 0회다. |
| 한도·DB 제약 | 서로 다른 직원 두 명의 분·일 버킷과 동일 직원의 여러 연결을 대조한다. 전달 헤더 변경·누락으로 인증 전 버킷이 바뀌지 않아야 한다. A에서 연결/토큰의 `erp:request`와 90일 초과 연결은 거절된다. B 뒤에도 구 연결의 scope는 그대로이고 재동의한 직원만 미리보기를 쓴다. |
| HTTP·운영 | Vercel 빌드 산출물에서 discovery가 HTML 아닌 JSON. 인스턴스를 바꾸어도 초기화·조회·폐기·한도가 작동한다. 비허용 Origin, 불일치 버전/Content-Type, 대형 본문/응답, 429·재시도·시간 초과, 페이지 경계/위조/다른 직원 커서, 결과가 전송되기 전 감사 실패를 확인한다. |
| 웹 확정·재시도 | 세 도구 각각에서 MCP 호출·링크 GET·취소만으로 업무 행/결재 알림 0건. 다른 직원·Bearer만 사용·CSRF 오류·연결 폐기·권한 하향·만료·내용/버전 변경은 저장 0건. 같은 링크 또는 같은 요청 키를 두 탭에서 동시에 확정하거나 응답 유실 뒤 재시도해도 업무 행은 1건이다. 최초 웹 확정 뒤에도 대표 결재 전 볼타·PG·은행 호출 0회. |

### 조사서 6장의 확인 필요 13건

앞 세 열은 조사서 원문이다. 마지막 열에 구현 때 확인할 절차를 적었다. 인증 시험에는 시험 계정을 사용하고, 운영 자료 확인은 해당 배포의 검수 단계에서 수행한다. [조사서 6장](PHASE1BP-MCP-RESEARCH.md)

| 항목 | 왜 중요한가 | 확인 방법 | 구현 때 확인할 절차·판정 |
|---|---|---|---|
| claude.ai 웹·Desktop이 쓰는 CIMD client_id URL | 허용 목록을 정확히 정한다 | 첫 연결 시 기록하거나, 예비안(고정 client ID)으로 우회한다 | 웹·Desktop 시험 연결을 각각 시작해 검증된 공개 client_id의 출처·경로와 문서 일치 여부만 점검한다. 요청 쿼리·코드·토큰은 기록하지 않는다. 미확인 문서는 허용하지 않는다. |
| claude.ai가 2026-07-28 전송을 쓰는지 | SDK v2가 두 시대를 다 받으니 막히지는 않는다 | 연결 뒤 기록에서 `era`를 본다 | 시험 연결에서 SDK가 판별한 era와 첫 메서드(initialize/server/discover)를 대조한다. 현대·legacy 고정 fixture도 각각 1회 통과해야 한다. |
| zod 3.25 스키마를 v2 `registerTool`에 넣으면 실제로 실패하는지 | `fromJsonSchema` 방식을 확정한다 | 구현할 때 시험한다 | 3.25.76 스키마 직접 등록과 fromJsonSchema 등록을 각각 컴파일·실행한다. 채택한 경로에서 기존 zod 3의 범위/날짜 검사가 거절되는 입력까지 확인한다. |
| v2 `AuthInfo`의 `extra` 칸 이름과 형식 | 직원 ID를 넘기는 방법이 달라진다 | SDK 타입 정의를 본다 | 설치된 2.4.0 선언과 2.1.2 어댑터로 최소 핸들러를 빌드한다. 두 직원의 동시 호출 문맥이 섞이지 않는지 확인한다. 확장 칸이 없으면 요청별 팩토리 문맥으로 전달한다. |
| simda.kr와 www 사이 리디렉트 | POST가 3xx를 받으면 연결이 실패한다. resource도 사용자가 넣은 URL과 정확히 같아야 한다 | `curl -I`로 본다(구현 단계) | 배포 검수에서 두 호스트의 HEAD와 정규 주소의 무인증 POST를 리디렉트 추적 없이 확인한다. 정규 POST는 3xx 없이 401과 정확한 resource_metadata를 반환해야 한다. |
| ERP 로그인 화면이 돌아올 주소를 받는지 | 동의 흐름에 필요하다 | 클라이언트 코드를 확인한다 | 로그아웃 상태에서 연결을 시작해 로그인 후 동일한 동의 요청으로 돌아오는지 본다. 외부 return URL은 거절하고 세션 계정 교체 시 재동의하는지 확인한다. |
| `erp_activity`의 entity·action에 DB CHECK 제약이 있는지 | `mcp` 값을 넣을 때 이전 SQL이 필요한지 정한다 | Supabase 스키마를 본다 | 기존 SQL과 운영자가 확인한 pg_constraint 정의를 대조한다. 기존 CHECK가 mcp를 제한하면 8장의 기존 entity/action 표기 방식을 검증한다. |
| Claude가 HTTP 429를 어떻게 처리하는지 | 요청 한도 응답 방식을 정한다 | 시험한다 | 시험 계정 한도를 낮춰 웹·Desktop·Code에서 HTTP 429와 isError를 각각 한 번 발생시킨다. 대기 안내·재시도·재로그인 여부와 원장 조회 0회를 비교한다. |
| claude.ai 커넥터를 Claude Code에서 쓸 때 요청이 어디서 나가는지 | IP 제한을 할지 판단한다 | 접근 로그를 본다 | Code에서 같은 서버를 가져온 연결과 직접 추가한 연결로 한 번씩 조회한다. 임시 검수에서 클라우드/직접 출구 구분만 비교하고 업무 감사에 원 IP를 저장하지 않는다. |
| Claude Code의 "Clear authentication"이 폐기 엔드포인트를 부르는지 | RFC 7009 엔드포인트가 필요한지 정한다 | 시험한다 | 검수용 연결을 만들고 Clear authentication을 실행한다. 시험용 RFC 7009 수신기에 호출 유무만 확인한다. 별도로 ERP ‘끊기’ 후 접근 401·갱신 invalid_grant를 확인한다. |
| `@modelcontextprotocol/express` 2.0.2의 `expectedResource` 전달 | 어댑터를 쓸 때만 해당 | 직접 검사하면 해당 없음 | 기본 설치 목록과 lockfile에 어댑터가 직접 포함되지 않는지 확인한다. 검증기를 직접 호출해 다른 resource의 유효 토큰을 거절하는 시험을 통과하면 해당 없음으로 종결한다. |
| 대표의 Claude 플랜과 Vercel 플랜 | 설정 단계, Firewall 사용 여부 | 사용자에게 확인한다 | 연결 준비 때 대표 계정의 Claude 구독과 Vercel 프로젝트 플랜을 확인한다. 실제 커넥터 추가 주체·화면을 안내하고 Firewall 제공 여부와 관계없이 DB 한도를 검수한다. |
| SDK가 `tools/list`의 `ttlMs`·`cacheScope`를 채우는지 | 2026판 필수 칸이다 | 구현할 때 응답을 본다 | 2026-07-28 tools/list의 응답을 두 역할·예치금 동의 전후로 캡처해 ttlMs와 cacheScope를 확인한다. SDK 기본값이 빠지면 역할별 목록을 공유 캐시하지 않는 설정으로 채워 재검수한다. |

## 8. 활동 기록·보존

- 설정의 활동 기록에 **직원 · 시각 · `via: mcp` · 고정 도구명 · 반환 건수**를 표시한다. 조회는 실제로 돌려준 행 수, 단건 요약·반환한 미리보기 한 건은 1, 빈 성공 목록은 0, 실패·거절은 NULL(결과 없음)이다. 전체 매칭 건수·금액·대상 ID·입력값·결과·메모 원문은 기록하지 않는다. 알 수 없는 이름은 고정값 `unknown_tool`로 기록해 입력문이 로그가 되지 않게 한다. 초기화 등 인증된 프로토콜 요청은 고정 메서드명·반환 건수 규칙으로 기록한다. 무인증 오류는 직원에 귀속하지 않고 합계 지표만 남긴다.
- 호출당 기존 `erp_activity`에 한 행을 기록한다. 9장 A가 더하는 `via='mcp'`, `mcp_tool_name`, `mcp_result_count`와 기존 직원·시각을 사용하며 `entity_id/ip/changes/note`는 비워 둔다. MCP 활동은 미리보기 호출을 기록한다. 실제 업무 변경은 ERP 웹 확정자의 활동으로 기록해 호출 건수와 저장 건수를 구분한다. `entity='mcp'`와 기존 `action='read'`를 호출 활동 분류에 사용한다. 기존 DB CHECK가 새 entity를 허용하지 않으면 허용된 `entity='auth'`에 같은 `via='mcp'`를 기록하도록 한다. 코드 교환·폐기 등 OAuth 사건은 별도 인증 활동에 고정 사건명만 기록한다. 연결 상태와 합쳐 보더라도 토큰·검색어·원 IP·결과 원문은 호출 활동에 포함하지 않는다. 기존 `store.botBills(staffId)`의 Slack 읽기 활동은 MCP에서 중복 생성하지 않는다. 메모와 1B 업무 스냅숏은 각각의 업무 원장에만 둔다.

- MCP와 OAuth 경로는 Express의 응답 본문 캡처·일반 예외 출력·APM 본문 수집에서 **파서보다 먼저** 제외한다. 토큰·코드·PKCE verifier·일회용 확정 링크/확인표·Authorization·Cookie·리디렉션 쿼리·DB 인자·요청/응답 본문을 인프라 로그에서도 수집하지 않는다. 오류에는 고정 코드만 쓴다. 조회·미리보기의 감사 기록이 실패하면 결과를 내보내지 않는다. ERP 웹 확정의 업무 감사가 실패하면 저장과 확인표 소비를 함께 롤백한다. [현재 API 응답 로그](../../server/app.ts)
- 활동 기록은 기존 ERP 접속기록 보존 기준(1년 이상·월 1회 점검)을 적용한다. 사용된 갱신 해시는 연결의 절대 만료까지 남겨 재사용을 검출한다. 만료된 접근 토큰·코드, 한도 버킷은 짧은 정리 주기로 삭제한다. 멱등 증적은 적어도 해당 작성의 재시도 가능 기간 동안 유지하며, 읽기 캐시·모델 대화 보관소를 ERP에 만들지 않는다.

## 9. 운영 DB 변경 SQL 초안과 반영 규칙

**미실행 · 추가형 초안.** A는 읽기 배포, B는 후속 작성 배포 때 각각 한 트랜잭션으로 적용한다. A에서 새 표와 기존 활동 표의 선택 열·CHECK·인덱스를 추가한다. B는 연결·토큰의 두 scope CHECK를 확장하고, 웹 확정 시 쓸 업무 메모·증적 표를 추가한다. 기존 열·데이터·동의 범위는 유지한다. 허용 출처에서 검증한 CIMD의 공개 client ID는 연결에, 실제 포트를 포함한 콜백은 인가 코드에 묶는다. DCR 등록 표나 클라이언트 비밀은 두지 않는다. 기존 직원·청구·은행·페이플·승인 결정 제약은 유지한다.

**A. 직원 연결·코드·토큰·감사·한도**

```sql
BEGIN;
DO $$ BEGIN
  IF current_user <> 'simda_app' THEN RAISE EXCEPTION 'simda_app 필요'; END IF;
END $$;

CREATE TABLE public.erp_mcp_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  staff_id uuid NOT NULL REFERENCES public.erp_staff(id),
  client_id text NOT NULL,
  resource text NOT NULL CHECK (resource = 'https://simda.kr/api/mcp'),
  scopes text[] NOT NULL CONSTRAINT erp_mcp_connections_scopes_a CHECK (
    scopes @> ARRAY['erp:read'] AND scopes <@ ARRAY['erp:read','erp:payple:read']),
  granted_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL, last_used_at timestamptz, revoked_at timestamptz,
  CHECK (expires_at > granted_at AND expires_at <= granted_at + interval '90 days')
);
CREATE INDEX erp_mcp_connections_staff ON public.erp_mcp_connections(staff_id, granted_at DESC);

CREATE TABLE public.erp_mcp_codes (
  code_hash bytea PRIMARY KEY CHECK (octet_length(code_hash) = 32),
  connection_id uuid NOT NULL REFERENCES public.erp_mcp_connections(id),
  redirect_uri text NOT NULL,
  s256_challenge text NOT NULL CHECK (s256_challenge ~ '^[A-Za-z0-9_-]{43}$'),
  expires_at timestamptz NOT NULL, used_at timestamptz
);
CREATE TABLE public.erp_mcp_tokens (
  token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
  connection_id uuid NOT NULL REFERENCES public.erp_mcp_connections(id),
  kind text NOT NULL CHECK (kind IN ('access','refresh')),
  resource text NOT NULL CHECK (resource = 'https://simda.kr/api/mcp'),
  scopes text[] NOT NULL CONSTRAINT erp_mcp_tokens_scopes_a CHECK (
    scopes @> ARRAY['erp:read'] AND scopes <@ ARRAY['erp:read','erp:payple:read']),
  issued_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  consumed_at timestamptz, CHECK (expires_at > issued_at),
  CHECK (kind = 'refresh' OR consumed_at IS NULL)
);
CREATE INDEX erp_mcp_tokens_connection ON public.erp_mcp_tokens(connection_id, expires_at);
CREATE UNIQUE INDEX erp_mcp_one_refresh ON public.erp_mcp_tokens(connection_id)
  WHERE kind = 'refresh' AND consumed_at IS NULL;

-- 기존 활동 행에는 새 열 세 개가 모두 NULL이다.
ALTER TABLE public.erp_activity
  ADD COLUMN via text,
  ADD COLUMN mcp_tool_name text,
  ADD COLUMN mcp_result_count integer,
  ADD CONSTRAINT erp_activity_mcp_fields CHECK (
    (via IS NULL AND mcp_tool_name IS NULL AND mcp_result_count IS NULL)
    OR (via IS NOT DISTINCT FROM 'mcp' AND staff_id IS NOT NULL
      AND entity_id IS NULL AND note IS NULL AND changes IS NULL AND ip IS NULL
      AND mcp_tool_name IS NOT NULL AND mcp_tool_name IN (
        'initialize','notifications/initialized','server/discover','ping','tools/list','unknown_tool',
        'find_customers','find_sites','find_channels','find_bills','find_deposits',
        'find_receivables','find_receivable_bills','get_today_summary','get_payple_balance',
        'add_note','create_bill_draft','request_bill_approval')
      AND (mcp_result_count IS NULL OR mcp_result_count >= 0))
  );
CREATE INDEX erp_activity_mcp_staff ON public.erp_activity(staff_id, created_at DESC)
  WHERE via = 'mcp';

CREATE TABLE public.erp_mcp_rate_buckets (
  -- 서버 키로 주체 종류와 식별자를 HMAC. IP나 토큰 원문을 넣지 않는다.
  bucket_hash bytea NOT NULL CHECK (octet_length(bucket_hash) = 32),
  window_kind text NOT NULL CHECK (window_kind IN ('minute','day_kst')),
  starts_at timestamptz NOT NULL, hits integer NOT NULL CHECK (hits > 0),
  PRIMARY KEY (bucket_hash, window_kind, starts_at)
);

ALTER TABLE public.erp_mcp_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.erp_mcp_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.erp_mcp_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.erp_mcp_rate_buckets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.erp_mcp_connections, public.erp_mcp_codes,
  public.erp_mcp_tokens, public.erp_mcp_rate_buckets
  FROM PUBLIC, anon, authenticated;
-- 공통 점검에서 신규 4개와 기존 erp_activity를 확인한 뒤 COMMIT.
```

연결 한 건이 갱신 토큰 계열 하나다. 교환에서는 연결·코드 행을 잠그고 미사용 조건으로 한 번만 갱신한다. 갱신·폐기·ERP 웹 확정 시 잠금 순서를 직원 → 연결 → 토큰/코드 → 업무 대상으로 통일한다. 토큰 범위가 연결 범위의 부분집합인지 서버에서 검사한다. A에서는 `erp:request`를 광고·발급하지 않는다. 직원·동작별 버킷을 분 시작과 KST 자정으로 정규화해 같은 트랜잭션에서 `INSERT … ON CONFLICT … DO UPDATE`하고, 한 연결을 새로 만들어도 같은 직원의 한도가 이어지는지 확인한다.

**B. 작성 미리보기 권한·웹 확정 증적**

```sql
BEGIN;
DO $$ BEGIN
  IF current_user <> 'simda_app' THEN RAISE EXCEPTION 'simda_app 필요'; END IF;
END $$;

-- 같은 트랜잭션에서 확장 제약을 먼저 검증한 뒤 A의 제약만 교체한다.
ALTER TABLE public.erp_mcp_connections
  ADD CONSTRAINT erp_mcp_connections_scopes_b CHECK (
    scopes @> ARRAY['erp:read'] AND scopes <@ ARRAY['erp:read','erp:payple:read','erp:request']) NOT VALID;
ALTER TABLE public.erp_mcp_tokens
  ADD CONSTRAINT erp_mcp_tokens_scopes_b CHECK (
    scopes @> ARRAY['erp:read'] AND scopes <@ ARRAY['erp:read','erp:payple:read','erp:request']) NOT VALID;
ALTER TABLE public.erp_mcp_connections VALIDATE CONSTRAINT erp_mcp_connections_scopes_b;
ALTER TABLE public.erp_mcp_tokens VALIDATE CONSTRAINT erp_mcp_tokens_scopes_b;
ALTER TABLE public.erp_mcp_connections DROP CONSTRAINT erp_mcp_connections_scopes_a;
ALTER TABLE public.erp_mcp_tokens DROP CONSTRAINT erp_mcp_tokens_scopes_a;

CREATE TABLE public.erp_mcp_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  author_id uuid NOT NULL REFERENCES public.erp_staff(id),
  client_id uuid REFERENCES public.erp_clients(id), site_id uuid REFERENCES public.erp_sites(id),
  channel_id uuid REFERENCES public.erp_channels(id), bill_id uuid REFERENCES public.erp_bills(id),
  body text NOT NULL CHECK (char_length(btrim(body)) BETWEEN 1 AND 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(client_id, site_id, channel_id, bill_id) = 1)
);
CREATE TABLE public.erp_mcp_write_receipts (
  staff_id uuid NOT NULL REFERENCES public.erp_staff(id), request_key uuid NOT NULL,
  tool_name text NOT NULL CHECK (tool_name IN ('add_note','create_bill_draft','request_bill_approval')),
  input_hmac bytea NOT NULL CHECK (octet_length(input_hmac) = 32),
  note_id uuid REFERENCES public.erp_mcp_notes(id), bill_id uuid REFERENCES public.erp_bills(id),
  approval_id uuid REFERENCES public.erp_approvals(id), created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (staff_id, request_key),
  CHECK ((tool_name='add_note' AND note_id IS NOT NULL AND bill_id IS NULL AND approval_id IS NULL)
      OR (tool_name='create_bill_draft' AND note_id IS NULL AND bill_id IS NOT NULL AND approval_id IS NULL)
      OR (tool_name='request_bill_approval' AND note_id IS NULL AND bill_id IS NOT NULL AND approval_id IS NOT NULL))
);
ALTER TABLE public.erp_mcp_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.erp_mcp_write_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.erp_mcp_notes, public.erp_mcp_write_receipts
  FROM PUBLIC, anon, authenticated;
-- 공통 점검에서 새 표 2개와 scope CHECK를 교체한 연결·토큰 표 2개를 확인한 뒤 COMMIT.
```

MCP 미리보기 발급 시에는 두 B 표에 행을 만들지 않는다. 웹 확정 시 직원·요청 키에 잠금을 잡고 같은 트랜잭션에서 업무 저장과 확정 증적을 기록한다. 증적의 기본키 `(staff_id, request_key)`가 일회용 확인표의 소비 기록이다. 기존 증적과 도구명·정규화 입력의 HMAC이 일치하면 중복 저장 없이 최초 결과를 안내한다. 다른 내용에는 충돌을 돌려주고, 업무 트랜잭션이 롤백되면 소비 기록도 남기지 않는다. 입력 지문 키는 증적의 재시도 기간 동안 유지한다.

**공통 운영 점검.** 각 묶음에서 Drizzle 정의와 생성 SQL을 대조한 후, 승인된 운영자가 simda에 `simda_app`으로 적용한다. `drizzle-kit push`·Supabase 관리 도구의 자동 마이그레이션은 사용하지 않는다. 아래 대상 목록은 A 예시이며 B에서는 `erp_mcp_notes`, `erp_mcp_write_receipts`, `erp_mcp_connections`, `erp_mcp_tokens` 네 이름을 사용한다. 이름 누락 0, 실제 표 주인 일치, RLS 켜짐, 정책·클라이언트 유효 권한 없음이 모두 맞아야 커밋한다. A의 기존 `erp_activity`에서는 이전 행의 새 열이 모두 NULL인지와 신규 CHECK·인덱스 생성도 검사한다. A는 연결과 토큰의 CHECK가 읽기 두 범위만 허용하고 연결 만료 상한이 90일인지 확인한다. B는 교체된 두 CHECK 모두 검증되었는지, 기존 연결·토큰의 scopes가 바뀌지 않았는지 대조한 뒤 새 동의를 연다. 실패 시 롤백, 커밋 뒤 새 연결로 재검사한다. [1A 운영 DB 규칙](PHASE1A-DESIGN.md)

```sql
WITH targets(name) AS (VALUES ('erp_mcp_connections'), ('erp_mcp_codes'),
  ('erp_mcp_tokens'), ('erp_activity'), ('erp_mcp_rate_buckets'))
SELECT t.name, c.relkind, pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity AS rls,
  EXISTS (SELECT FROM pg_policies p WHERE p.schemaname='public' AND p.tablename=t.name) AS has_policy,
  EXISTS (SELECT FROM (VALUES ('anon'),('authenticated')) r(n)
    CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('DELETE'),('TRUNCATE'),
      ('REFERENCES'),('TRIGGER')) v(n) WHERE has_table_privilege(r.n,c.oid,v.n)) AS client_has_privilege
FROM targets t LEFT JOIN pg_class c ON c.oid=to_regclass('public.' || t.name);
-- 결과 행 수 = A 5 / B 4, 각각 relkind='r', owner='simda_app', rls=true,
-- has_policy=false, client_has_privilege=false이면 COMMIT. 아니면 ROLLBACK.
```

## 10. 결정됨

| 항목 | 확정 사항 |
|---|---|
| 첫 운영 사용자 | 대표 1명에게 먼저 개방한다. 직원 권한 차이는 member 시험 계정으로 검수한다. |
| Claude Code 인증 | claude.ai·Desktop과 같은 ERP 직원 OAuth를 사용한다. |
| 토큰 수명·연결 만료 | 접근 15분, 갱신 30일 미사용 시 만료, 최초 동의로부터 최대 90일에 재동의한다. 사용된 갱신 토큰 재사용 시 해당 연결을 자동 폐기한다. |
| 페이플 예치금 | 대표도 별도로 선택해 동의해야 한다. 직원에게는 전용 도구를 등록하지 않는다. |
| 후속 쓰기 | 읽기 검수 뒤 메모·청구 초안·승인 요청의 미리보기 3종을 한 묶음으로 배포한다. 기존 연결은 재동의해야 한다. 저장과 승인 요청은 해당 직원이 일회용 링크로 ERP 웹에서 확정한다. 지정 대표의 발행 승인·은행 확정·출금은 기존 ERP 절차를 따른다. |

남은 정책 질문은 없다. 운영 준비 때 대표의 Claude 플랜과 Vercel 프로젝트 플랜을 확인한다. 나머지 7장의 확인 항목은 구현·호환 시험으로 판정한다.
