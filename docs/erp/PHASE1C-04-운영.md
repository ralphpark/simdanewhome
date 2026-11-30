# 페이플 예치금 운영

## 첫 연결

1. 운영 담당자가 1B와 1C-01·02가 반영된 ERP DB에서 `simda_app`으로 `PHASE1C-04.sql`을 실행한다. 표 소유자, RLS, 클라이언트 유효 권한 검사가 실패하면 트랜잭션이 중단된다. ERP와 99 서버 봇이 새 결재 종류를 읽을 수 있는 버전인지 확인한 뒤 첫 신청을 연다.
2. 페이플에서 simda.me의 Hub 상품·잔액 조회 권한과 환경별 가맹점 ID/키를 확인한다. 99 서버의 **외부 고정 송신 IP**를 테스트·운영 각각 허용 목록에 등록한다. 관리자 수동 이체의 수취 계좌로 심다 국민은행 법인 주거래 계좌를 확인한다.
3. 99 서버 봇 서비스 계정에 아래 변수를 설정한다. 테스트부터 가맹점 관리자 표시액과 같은 시점의 잔액을 대조한다. 운영 전환 시 환경과 자격을 함께 바꾼다.

| 99 서버 변수 | 값과 용도 |
| --- | --- |
| `PAYPLE_HUB_ENV` | 정확히 `test` 또는 `live`. 누락·오타는 봇 로그에 ‘설정 오류’로 표시되며 페이플 조회를 중단한다 |
| `PAYPLE_HUB_CST_ID` | 해당 환경의 Hub `cst_id` |
| `PAYPLE_HUB_CUST_KEY` | 해당 환경의 Hub `custKey` |
| `PAYPLE_OUTBOX_DIR` | 재시작 후에도 보존되는 봇 전용 쓰기 디렉터리. 기본값은 실행 폴더의 `.payple-outbox` |
| `ERP_BASE_URL`, `ERP_BOT_TOKEN` | 기존 ERP 봇 주소와 봇 토큰. ERP에는 기존 봇 토큰만 필요 |

기존 봇·소켓·모델 설정은 [슬랙 봇 운영 문서](SLACK-BOT.md)를 따른다. `node script/build-slack-bot.mjs`가 `dist/slack-bot.mjs`를 만든다. 99 서버의 기존 봇 서비스에서 해당 번들을 Node 22로 실행한다(`node dist/slack-bot.mjs`, 또는 기존 서비스의 번들 경로). 봇 한 프로세스가 승인 DM과 같은 15초 주기로 ERP를 확인한다. 고정 IP·봇 인증·재시작 관리를 공유하고 별도 인바운드 연결이나 크론을 두지 않는다.

## 조회와 경고

- 대표의 ‘지금 조회’와 매일 09:00 KST 예약은 해당 환경의 미처리 요청을 공유한다. 09시 이후 서버가 돌아오면 그날 예약을 처리한다. 실패한 예약은 실패 응답 시각부터 5분 뒤, 두 번째 실패는 15분 뒤 다시 조회한다. 환경별 하루 최대 3회이며 각 시도의 결과와 코드가 남는다. 대표는 소진 후에도 ‘지금 조회’를 사용할 수 있다. 환경은 정상이고 가맹점 ID나 키가 없으면 ERP는 미연결로 표시한다.
- 60초 토큰은 99 서버 메모리에 둔다. 봇은 발급 응답을 받은 시점부터 50초 동안 재사용하며, 잔액 조회 도중 인증 만료를 받으면 토큰을 한 번 새로 발급받아 조회한다. ERP에는 금액, 기준 시각, 시작·응답 시각과 결과 코드가 남는다. ERP 전송 실패 시 정제한 결과를 로컬에 두고 재전송한다. 운영자가 시계·동시 실행 문제를 확인해야 하는 입력은 전송 폴더의 `review-*.json`에 보관한다.
- 카드는 최신 확인 잔액과 함께 최근 실패·미연결·조회 대기를 표시한다. 성공 기준 시각에서 24시간을 넘기면 갱신 지연이다. 부족은 0원 미만, 주의는 대표가 설정한 여유 한도 미만이다. 운영 구간이 바뀔 때 연결된 활성 대표의 DM으로 송달한다. 테스트 조회와 꺼내기는 운영 경고·은행 대조에서 제외한다.
- 직전 확인된 운영 잔액과 비교해 하락액과 하락률이 설정값을 **둘 다 초과**하면 카드는 기존 확인 잔액과 급락 조회액을 함께 표시한다. 기본 기준은 100만 원과 50%이며 대표가 ERP 예치금 설정에서 조정한다. 하락률은 직전 잔액의 절댓값을 기준으로 계산하며, 직전 값이 0원이면 금액 한도를 초과하는 하락을 확인 대상으로 본다.
- 급락 구간 진입 시 한 차례 대표 확인 DM을 보낸다. 대표는 페이플 관리자에서 운영 잔액을 대조한 뒤 ERP의 최신 조회에서 ‘페이플 관리자 잔액과 대조 완료’를 누른다. 확인 후 해당 잔액에 맞는 부족·주의·회복 알림이 발송된다. 이후 조회가 급락 범위를 스스로 벗어나면 새 조회액을 반영한다.

## 꺼내기와 국민은행 대조

대표가 환경·금액·국민은행 별칭·사유·통장 표시 6자와 지정 승인자를 확인해 신청한다. 승인자는 웹 승인함이나 승인 DM에서 결정한다. 자기승인에는 재확인과 사유가 필요하다. 신청 내용을 바꾸면 새 버전의 승인을 받는다.

대표가 ‘실행 시작’을 눌러 승인을 사용한 뒤 **페이플 관리자에서 직접** 주거래 계좌·금액·동일한 6자를 입력한다. 처리 결과가 모호하면 관리자 이력을 조회한다. 완료 참조·실지급액·한국 시각을 기록하면 은행 대조 대상이 된다. 실지급액 칸에는 페이플 관리자에서 확인한 금액을 직접 입력한다.

첫 실제 국민은행 입금에서 내부 코드(`심다`와 영문 대문자·숫자 4자)가 찍힌 칸을 확인하고 대표가 ERP 설정에서 ‘적요’ 또는 ‘보낸 분·받는 분’을 지정한다. 회사 계좌·실지급액·확정된 칸의 전체 문구가 같고, 한국 완료일부터 이후 평일 3일(월~금, 공휴일 별도 보정 없음)까지 유일한 입금이면 ‘페이플 출금 후보’로 표시한다. 결과 기록과 은행 자료 중 나중 것이 도착할 때 대조한다. 직원의 입금 가져오기에서는 은행 행의 분류와 미수를 그대로 둔다. 대표가 입금 연결 화면에서 완료 참조·통장 표시·금액을 대조하고 ‘페이플 출금으로 확정’을 누르면 ‘청구 아님(페이플 출금)’을 기록한다. 확정 시점에 중복이나 금액 차이가 생겼으면 다시 확인해야 한다. 대표가 해제한 짝은 다시 후보로 올리지 않는다.

## 로컬 인수 결과와 병합 범위

2026-12-01 child worktree에서 ERP·슬랙 테스트 **286개 통과**, 실패·건너뜀 0개였다. `npx tsc --noEmit` 오류 0개, `npx vite build`와 `node script/build-slack-bot.mjs` 종료 코드 0이었다. 회귀 검증은 직원 가져오기와 대표 분류, 급락 확인·알림, 가짜 Hub의 만료 응답, 정시 재시도, SSR 결과 양식, 운영 SQL의 금액 제약을 포함한다. 가짜 ERP 응답과 로컬 Chrome에서 360px·1280px로 급락 표시·대표 확인 후 잔액 갱신·실지급액 빈칸과 필수 입력을 확인했다. Vite는 500kB 초과 청크 경고를 냈다. 운영 SQL 실행, 실제 IP 허용·잔액·DM 송달·수취 계좌 확인은 운영 반영 때 진행한다.

| 영역 | 변경 파일 |
| --- | --- |
| 화면 `client/src/erp/` | `Payple.tsx`, `Bank.tsx`, `Billing.tsx`, `ErpApp.tsx`, `Payments.tsx`, `WorkspaceShell.tsx` |
| 공통 `shared/` | `erp-payple.ts`, `erp-payple-schema.ts`, `erp-payments.ts`, `erp-schema.ts` |
| ERP `server/erp/` | `payple-balance.ts`, `payple-reconcile.ts`, `payple-routes.ts`, `payple-withdrawals.ts`, `bank-store.ts`, `bill-issue.ts`, `billing-records.ts`, `billing-service.ts`, `payment-ledger.ts`, `payment-reads.ts`, `payment-rules.ts`, `slack-billing.ts`, `store.ts`, `workspace-routes.ts` |
| 99 서버 `server/slack/` | `payple-hub.ts`, `payple-worker.ts`, `approvals.ts`, `bot.ts` |
| 검증 | `server/erp/payple.test.ts`, `server/erp/test-helpers/billing-fixture.ts`, `server/erp/workspace.test.ts`, `server/slack/payple.test.ts`, `server/slack/approvals.test.ts` |
| 운영 `docs/erp/` | `PHASE1C-04.sql`, 이 문서 |

병합 직전 원래 작업 폴더 변경 목록과 다시 대조한다. 보고 시점에 실제로 겹친 파일은 `client/src/erp/Bank.tsx`, `server/erp/bank-store.ts`, `server/erp/billing-service.ts`, `server/erp/payment-reads.ts`, `server/erp/workspace-routes.ts`, `server/erp/workspace.test.ts`, `server/slack/bot.ts`다. 묶음 3이 공통 표를 확장하면 `shared/erp-schema.ts`도 확인한다. `package-lock.json`은 원본으로 복원했고 검증 뒤 HEAD와 파일 해시가 같았다. `.codegraph/`는 워크트리 로컬 색인이다.
