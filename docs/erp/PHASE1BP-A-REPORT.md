# 1B+ 묶음 A 구현·검증 보고

직원 OAuth로 Claude에서 ERP를 조회하는 경로를 구현했다. 일반 조회는 8개다. 대표가 페이플 예치금에 별도로 동의하면 9번째 도구가 열린다. ERP 설정의 **Claude 연결**에서 직원은 본인 연결, 대표는 전 직원 연결의 사용 시각·만료·최근 활동을 확인하고 연결을 끊을 수 있다.

## 로컬 검증

| 실행 | 결과 |
|---|---|
| `npx tsx --test server/slack/*.test.ts server/erp/*.test.ts server/erp/mcp/*.test.ts` | 23개 파일, 354개 통과. 실패·취소·건너뜀 0개 |
| `npx tsc --noEmit` | 오류 0개 |
| `npx vite build` | 성공. 번들 크기, Browserslist 데이터, PostCSS 경고가 출력됨 |
| `node script/build-slack-bot.mjs` | 성공 |
| 실제 Chrome 158.0.8127.37 | 로컬 HTTPS 동의 화면의 허용 버튼을 누르자 ERP와 동일한 Origin으로 POST됐다. 브라우저에서 303을 관측했고 별도 루프백 포트의 콜백이 발급 코드·원래 state·issuer를 정확히 한 번 받았다. |
| `node script/vercel-build.mjs` (묶음 A 최초 검증) | 격리된 로컬 경로에서 Vercel 함수 번들 생성. discovery 3개 경로와 `/api/mcp`가 SPA보다 먼저 함수로 연결됨 |
| Chrome 360px (묶음 A 최초 검증) | 운영용 프런트 빌드와 모의 직원 응답으로 설정 화면을 열었을 때 뷰포트와 문서 너비 모두 360px. 커넥터 주소와 ‘연결 끊기’ 표시 |

OAuth·MCP 통합 시험은 루프백 Express, 실제 세션 미들웨어, 설치된 SDK, 모의 CIMD와 저장소를 사용했다. 세션 회전, 인가 값 변조, 다른 직원, 취소·만료·재사용, 두 전송 버전, 권한 재검사, 응답과 감사 실패, 한도·시간 초과를 검증했다. 토큰 서비스의 SQL 호출 순서와 범위·회전·재사용 폐기 분기는 모의 DB 드라이버에서 검증했다. 실제 PostgreSQL의 잠금 경합·트리거·권한은 운영 SQL 적용 및 시험 계정 검수가 필요하다.

## 두 검토의 수정 결과

| 항목 | 수정 및 회귀 확인 |
|---|---|
| H1 | 동의 페이지의 CSP는 서버 세션에 검증해 둔 콜백의 출처 하나와 자체 출처만 `form-action`으로 허용한다. 실제 Chrome에서 기존 `no-referrer`가 동일 출처 POST의 Origin도 `null`로 만들어 403을 일으키는 것을 확인했다. 동의 페이지에만 `strict-origin`을 적용한 뒤 동일 Origin 검사와 폼을 유지한 채 실제 리디렉트를 통과했다. 웹 콜백은 응답 헤더로, 루프백은 포트까지 브라우저로 검증했다. |
| H2 · L5 · L6 | 이미 소비한 코드 재사용은 PKCE·콜백 대조 전에 해당 연결을 폐기하고 `invalid_grant`를 반환한다. 유효한 갱신 때에도 만료 토큰·버킷·nonce를 정리하며, 사용한 갱신 해시는 연결 만료까지 유지한다. 동의·코드 교환·재사용 폐기·대표의 타인 연결 해제는 해당 변경과 같은 트랜잭션에서 고정 사건 한 행을 기록한다. 직원과 사건명만 기록하며 검색어·토큰·원문·IP를 저장하지 않는다. |
| M1 · M2 | 기존 ERP 로그인과 같은 Express `req.ip`와 `trust proxy=1`을 사용한다. 인증 전과 코드 교환은 주소당 분 10회, 유효한 갱신은 연결당 분 10회다. 도구 호출만 직원당 분 10회·한국 날짜 하루 100회에 포함한다. 초기화·조회 목록·ping·알림 등은 직원당 분 60회로 별도 집계한다. |
| M3 | MCP와 Slack 조회의 자유문자에 공통 가림 함수를 쓴다. 비밀번호·현관·도어락 등 라벨, 출입·키패드 같은 문맥의 연속 숫자 4자리 이상, 도메인·스킴 없는 링크는 필드 전체를 가린다. 공개 문자열은 제어문자를 제거하고 200자로 제한한다. 이메일은 공개 문자열에서 가린다. Slack이 기존 메모에 덧붙일 때는 안전한 원문의 줄바꿈·공백을 유지해 변경 충돌 검사가 작동한다. |
| L1 · L2 · L8 | 업무 오류는 고정된 사유와 한국어 안내를 반환한다. 예치금에 추가 동의해야 하는 대표에게는 403과 `scope="erp:read erp:payple:read"`를 반환한다. 알림은 빈 202, 미지원 메서드·SDK 오류·64 KiB 초과 응답은 유효한 원래 요청 ID를 돌려준다. |
| L3 · L4 | 인가·토큰 입력의 확장 매개변수는 무시하고 알려진 필드만 검증한다. CIMD는 허용한 정확한 HTTPS 문서 주소만 가져온다. 같은 도메인의 다른 경로도 조회 전에 거절하는 회귀 시험을 추가했다. |
| L7 | 기존 99 서버 봇을 위해 헤더 없는 거래처·채널·거래처 집계 호출을 유지하고 두 계약을 시험했다. 99 서버 봇 갱신 확인 뒤 세 경로에서 `staff-v1`을 필수로 전환한다. |
| L9 · 기존 활동 | 활동 CHECK에 묶음 B의 세 예정 사건명(`add_note`, `create_bill_draft`, `request_bill_approval`)을 미리 허용했다. 이후 같은 CHECK를 교체할 필요가 없다. 이 허용 목록은 활동 기록 전용이며 A의 연결·토큰 scope는 읽기 두 개다. 새 활동 열 세 개는 기존 행에서 모두 NULL이어서 기존 entity·action과 관계없이 첫 조건을 통과한다. SQL은 `NOT VALID`로 제약을 추가한 뒤 같은 트랜잭션에서 `VALIDATE CONSTRAINT`로 실제 전체 행을 확인한다. 운영 행 수와 실제 검증 결과는 SQL 적용 시 확인한다. |
| L10 | 직원 비밀번호 변경·대표 초기화는 비밀번호 갱신과 같은 트랜잭션에서 해당 직원의 활성 MCP 연결을 명시적으로 폐기한다. 두 경로 모두 폐기 실패 시 롤백되는 것을 검증했다. 직접 DB에서 바뀌는 경우에는 기존 트리거가 적용된다. |

## 변경 파일

| 영역 | 파일 |
|---|---|
| 직원 OAuth, 연결 관리, MCP 전송과 감사 | `server/erp/mcp/oauth.ts`, `server/erp/mcp/access.ts`, `server/erp/mcp/routes.ts`, `server/erp/mcp/transport.ts` |
| 공용 도구 계약·조회와 Slack | `shared/erp-tool-contracts.ts`, `shared/erp-validation.ts`, `server/erp/tool-reads.ts`, `server/erp/store.ts`, `server/erp/bill-reads.ts`, `server/erp/payment-ledger.ts`, `server/erp/payment-reads.ts`, `server/erp/workspace-routes.ts`, `server/erp/auth.ts`, `server/slack/erp-api.ts`, `server/slack/erp-tools.ts` |
| 파서·로그·배포 경로 | `server/app.ts`, `server/api-logging.ts`, `server/body-parsers.ts`, `script/vercel-build.mjs` |
| ERP 설정과 로그인 복귀 | `client/src/erp/ClaudeConnections.tsx`, `client/src/erp/ErpApp.tsx`, `client/src/erp/WorkspaceShell.tsx`, `client/src/erp/staff.css` |
| 시험 | `server/erp/mcp/access.test.ts`, `server/erp/mcp/http.test.ts`, `server/erp/mcp/reads.test.ts`, `server/erp/mcp/chromium.test.ts`, `server/erp/workspace.test.ts`, `server/slack/erp-tools.test.ts` |
| 운영 SQL과 보고서 | `docs/erp/PHASE1BP-A.sql`, `docs/erp/PHASE1BP-A-REPORT.md` |

## 조사서 6장의 확인 항목

| 번호 | 항목 | 결과와 남은 확인 |
|---|---|---|
| 1 | 웹·Desktop의 CIMD client ID | 정확한 주소를 허용한 모의 문서에서 문서 ID·공개 클라이언트 인증 방식·등록 콜백을 확인했다. 웹·Desktop의 실제 주소는 첫 연결에서 확인해 허용 목록에 추가한다. |
| 2 | claude.ai의 전송 버전 | 로컬에서 `2025-11-25` 초기화, `2026-07-28` discovery, 양쪽 도구 호출이 성공했다. 웹이 실제로 선택하는 버전은 배포 후 확인한다. SDK의 `responseMode: "json"`은 최신 전송에만 적용돼 2025 요청은 SDK 판별 뒤 요청별 `enableJsonResponse: true` 전송으로 처리한다. |
| 3 | zod 3 직접 등록 | 저장소 zod 3.25.76을 직접 넘긴 컴파일 시험에서 TS2769. 타입을 우회하면 등록은 되지만 실제 `tools/list`가 `-32603`을 반환했다. `fromJsonSchema`와 핸들러의 zod 3 재검사는 통과했다. SDK 내부 zod는 4.6.7이다. |
| 4 | `AuthInfo.extra` | 설치된 타입에서 `extra`를 사용해 컴파일했다. Node 어댑터를 통과한 동시 대표·직원 요청에 각각 맞는 도구 목록이 반환됐다. |
| 5 | `simda.kr`와 `www` 리디렉트 | 빌드 경로와 로컬 무인증 POST의 401·challenge를 확인했다. 실제 도메인 간 리디렉트는 배포 후 확인한다. |
| 6 | ERP 로그인 복귀 | ERP의 내부 동의 경로와 로그인 복귀를 연결했다. 로그인 때 세션 ID가 바뀌어도 같은 요청만 이어지고, 다른 직원으로 바꾸면 앞선 요청의 동의가 거절됐다. |
| 7 | `erp_activity`의 기존 DB 제약 | 저장소 기존 분류 `entity='auth'`, `action='read'`에 `via='mcp'`와 도구명·결과 건수를 결합했다. 운영의 실제 CHECK·권한은 SQL 적용 전 확인한다. |
| 8 | Claude의 429 처리 | HTTP 429, `Retry-After`, 조회 실행 0회를 검증했다. 웹·Desktop·Code의 재시도 표시·동작은 실연결에서 확인한다. |
| 9 | Code의 연결 출구 | Express가 한 단계 프록시 뒤에서 선택한 주소를 기존 ERP 로그인과 동일하게 쓴다. 임의의 앞쪽 전달 주소와 X-Real-IP를 바꿔도 선택된 주소는 같다. 주소 검증에 실패하면 공유 `unknown` 버킷을 쓴다. 운영 Vercel의 프록시 경계와 Code의 연결 출구는 배포 후 확인한다. |
| 10 | Code의 Clear authentication | ERP의 끊기 권한 조건과 폐기 후 토큰 거절을 로컬에서 검증했다. Code가 RFC 7009 요청을 실제로 보내는지는 미확인이다. |
| 11 | Express 어댑터의 `expectedResource` | `@modelcontextprotocol/express` 의존성이 없다. 자체 검증에서 다른 resource의 토큰·교환·갱신이 거절됐다. |
| 12 | Claude·Vercel 플랜 | 운영 계정에서 대표의 커넥터 추가 권한과 Vercel 플랜을 확인한다. 한도는 직원별 DB 버킷으로 집계한다. |
| 13 | 최신 `tools/list` 캐시 | 2026 응답에서 `ttlMs=0`, `cacheScope=private`와 역할별 도구 목록을 확인했다. |

## 운영 반영과 첫 연결

1. 운영자가 `simda_app`으로 추가형 SQL을 먼저 적용한다. 연결·일회용 동의·코드·토큰·요청 한도 테이블, 활동 열, 직원 변경 트리거와 권한 검사를 한 트랜잭션에 담았다. 비활성화·비밀번호 변경은 연결을 폐기하고 대표 권한을 내리면 예치금 동의를 제거한다. [운영 SQL](PHASE1BP-A.sql)
2. ERP 서버를 먼저 배포하고 99 서버의 Slack 봇을 갱신한다. 새 봇의 거래처·채널 조회는 `staff-v1` 헤더로 활성 연결 직원을 확인한다. 99 서버에서 세 경로의 새 헤더를 확인한 뒤 구 봇 호환 경로를 닫는다. 기존 DB·세션 설정을 사용한다.
3. 대표 계정에서 **Customize → Connectors → + Add → Add custom connector**를 열고 이름 ‘심다 ERP’, 주소 `https://simda.kr/api/mcp`를 입력한다. 조직 관리형이면 조직 Owner가 먼저 등록한다.
4. **Sign in now → Use Claude’s published identity → Add → Connect**를 선택한다. 운영자는 첫 연결의 인가 요청에서 웹·Desktop이 보낸 `client_id`만 확인하고 Claude 게시 문서의 정확한 HTTPS URL을 `ERP_MCP_CIMD_CLIENT_IDS`에 쉼표로 구분해 등록한 뒤 다시 연결한다. 전체 인가 주소·코드·토큰은 복사하거나 로깅하지 않는다. Code의 기본값은 `https://claude.ai/oauth/claude-code-client-metadata`다. 게시 주소가 바뀌면 `ERP_MCP_CODE_CIMD_CLIENT_ID`로 교체한다. 본인이 시작한 연결인지, 표시된 클라이언트와 반환 주소가 맞는지 확인하고 ERP에 로그인한다. 예치금이 필요하면 별도로 선택한다.
5. Claude 대화의 커넥터 메뉴에서 ‘심다 ERP’를 켜고 “오늘 입금 자료가 있는지 알려줘”를 묻는다. ERP 설정에서 최근 조회와 끊기를 확인하고, 직원 시험 계정으로 일반 도구 8개와 예치금 차단을 대조한다. Desktop은 같은 계정의 원격 커넥터를 사용한다. Code에서 직접 추가할 때는 `claude mcp add --transport http --scope user simda-erp https://simda.kr/api/mcp` 뒤 `/mcp`에서 인증한다.

로컬 작업본까지 검증했다. SQL 적용, 배포, 실제 Claude·운영 DB·Node 24 함수 런타임 검수, 커밋과 푸시는 수행하지 않았다.
