# ERP 1B+ MCP 묶음 B 구현 보고

Claude에서 거래처·현장·채널·청구 메모, 청구 초안, 기존 초안의 승인 요청을 미리 볼 수 있다. 미리보기와 링크 열람으로 생기는 업무 행과 결재 알림은 각각 0건이다. 직원이 ERP에서 확정하면 메모는 기존 활동 메모에, 초안과 승인 요청은 기존 청구·결재 경로에 저장된다. 승인 요청을 확정한 뒤의 상태는 **승인 대기**다.

## 운영 적용과 재동의

1. 운영자가 묶음 A가 적용된 DB에서 `simda_app`으로 B SQL을 실행한 뒤 앱을 배포한다. SQL은 연결·토큰 scope CHECK를 확장하고 일회성 처리 증적 표의 소유자, RLS, 클라이언트 권한을 확인한다. 기존 행의 scope 값은 보존된다. 새 환경 변수나 패키지는 없다. [운영 SQL](PHASE1BP-B.sql)
2. 작성 미리보기를 사용할 직원은 ERP의 **설정 › Claude 연결**에서 해당 연결을 끊는다. Claude의 **설정 › 커넥터**에서 심다 ERP를 다시 연결한다. 새로 추가할 때 주소는 `https://simda.kr/api/mcp`다.
3. 본인 ERP 계정으로 로그인해 **메모·청구 초안·승인 요청 미리보기 (ERP에서 확정해야 저장)** 항목을 선택하고 허용한다. 대표의 페이플 예치금 체크는 별도로 선택한다. 읽기만 필요한 기존 연결은 그대로 사용할 수 있다.
4. Claude에서 청구 초안을 미리 보고, 5분 안에 **ERP에서 확정** 링크를 연다. 거래처·금액·계산서 수신처를 확인하고 **초안 저장**을 누른다. 기존 초안의 승인 요청도 별도의 미리보기와 ERP 확정을 거친다.

## 동작과 기록

- `erp:request`에 동의한 대표와 직원에게만 세 도구가 나타난다. 기존 연결로 직접 호출하면 HTTP 403과 `scope="erp:read erp:request"`를 돌려준다. 도구 목록에는 결재 결정·세금계산서 발행·출금·은행 확정 동작이 없다.
- 1~16개 품목의 공급가액·부가세 포함 해석에는 Slack과 같은 계산 함수를 사용한다. 금액 기준이 모호하면 두 해석을 보여 주고 확인표 발급은 기준을 선택할 때까지 보류한다.
- 확인표는 기존 세션 비밀키를 이용해 인증 암호화한다. URL 경로에는 무작위 확인표의 해시, 프래그먼트에는 확인표를 담는다. 화면은 프래그먼트를 주소에서 지우고, 직원 세션으로 본문을 전송한다. 결재 수신 이메일은 ERP 검토 화면에 표시한다.
- ERP 확정 POST가 같은 출처·직원·세션 확인값·현재 역할·연결 동의·만료·대상 버전을 재검사한다. 확정 증적, 업무 저장, `via=mcp` 활동을 한 트랜잭션으로 처리한다. 중복 클릭과 응답 유실 뒤 재시도로 생기는 업무 행은 최대 1건이다. 일반 MCP 활동에는 도구명과 결과 건수만 기록한다.
- 99 서버의 Slack 클라이언트는 거래처 검색·채널 조회·거래처 집계에서 이미 `staff-v1`과 연결 직원 헤더를 보낸다. ERP는 두 헤더와 활성 직원 연결을 확인한다.

## 두 검토 반영

- 메모·품목·거래처명은 NFKC 정규화와 제어·서식 문자 제거를 거친 뒤 길이·계좌 검사를 받는다. 메모 본문에는 줄바꿈(LF)을 허용한다. Slack 청구도 같은 이름 검사를 쓴다. ERP 검토 응답과 새 MCP 승인 스냅숏은 기존 장부에서 가져온 표시값도 정리한다. 기발급 승인 스냅숏은 생성 당시 버전으로 대조한다.
- 같은 직원·요청 키·내용의 재확정은 `{saved: true, already: true}`로 응답한다. 화면에는 ‘이미 저장된 요청입니다(최초 결과)’가 표시된다. 같은 키로 내용을 바꾸면 HTTP 409가 반환된다.
- 쓰기 미리보기의 고정 사유는 `owner_missing`, `version_changed`, `not_draft`, `amount_out_of_range`, `too_many_lines`다. 오류에는 원문이나 금액을 담지 않는다. 세 도구 모두 작업별 새 UUID와 재시도 시 키 재사용을 안내하고 `readOnlyHint: false`, `destructiveHint: false`를 제공한다.
- ERP 화면은 자유문자와 금액을 별도 요소에 표시하고 자유문자의 쓰기 방향을 격리한다. 과세유형이 비어 있으면 ‘미정’으로 표시한다. ‘메모 저장’, ‘초안 저장’, ‘승인 요청 보내기’ 버튼 바로 위에는 본인이 직접 요청한 경우에만 확정하라는 경고가 있다.
- 이번 검토에서 운영 SQL 파일은 그대로다. 설계서 9장을 실제 SQL에 맞춰 확정 증적 표 1개 추가와 운영 검사 대상 3개로 정정했다.

## 변경 파일

| 영역 | 파일 |
|---|---|
| 도구와 ERP 확정 처리 | `server/erp/mcp/write-input.ts`, `write-store.ts`, `confirm.ts` (같은 디렉터리), `server/erp/store.ts`, `server/erp/billing-service.ts`, `server/slack/invoice-draft.ts`, `shared/erp-mcp-confirm.ts`, `shared/erp-validation.ts`, `server/erp/billing-domain.ts`, `billing-records.ts`, `slack-billing.ts`, `error.ts` (같은 디렉터리) |
| OAuth·도구 등록·HTTP·Slack 권한 | `server/erp/mcp/oauth.ts`, `access.ts`, `routes.ts`, `transport.ts` (같은 디렉터리), `server/app.ts`, `server/body-parsers.ts`, `server/erp/workspace-routes.ts`, `script/vercel-build.mjs` |
| ERP 화면 | `client/src/erp/ClaudeConfirm.tsx`, `ClaudeConnections.tsx`, `ErpApp.tsx`, `staff.css` (같은 디렉터리) |
| 회귀 테스트 | `server/erp/mcp/writes.test.ts`, `http.test.ts`, `access.test.ts` (같은 디렉터리), `server/erp/workspace.test.ts`, `server/erp/test-helpers/billing-fixture.ts`, `server/slack/erp-tools.test.ts`, `server/slack/invoice-draft.test.ts` |
| SQL·문서 | `docs/erp/PHASE1BP-B.sql`, `PHASE1BP-MCP-DESIGN.md`, `PHASE1BP-B-REPORT.md` (같은 디렉터리) |

## 로컬 검증

| 실행 | 결과 |
|---|---|
| `npx tsx --test server/slack/*.test.ts server/erp/*.test.ts server/erp/mcp/*.test.ts` | 24개 파일, 372개 통과. 실패·건너뜀·취소 0개 |
| `npx tsc --noEmit` | 오류 0개 |
| `npx vite build` | 성공. Browserslist 데이터, PostCSS, 번들 크기 경고가 출력됐다. |
| `node script/build-slack-bot.mjs` | 성공 |
| 별도 Chrome 158.0.8127.37, 360px | 빌드한 ERP를 루프백 모의 직원 API에 연결했다. 링크에서 로그인하면 원래 검토 화면으로 돌아왔고 금액 11,000원·거래처·수신 이메일이 가로 스크롤 없이 표시됐다. 버튼 바로 위 경고, 품목명의 쓰기 방향 격리와 과세유형 ‘미정’을 확인했다. 확정 POST는 클릭 전 0회, 클릭 후 1회였다. 같은 링크를 다시 열면 최초 결과 안내만 표시됐다. |

회귀 테스트는 SDK 요청과 ERP 세션, 기존 청구 서비스와 트랜잭션 모의 저장소를 사용했다. 만료·다른 직원·세션 확인값 불일치·변조·연결 폐기·역할 변경·버전 변경·동시 확정·커밋 실패 후 재시도와 저장 건수를 확인했다. 실제 운영 DB의 권한과 잠금, 배포 후 Claude 재동의는 운영 검수 항목이다.
