# 심다 슬랙 비서 봇 — 설계·구현 지시서

작성 2026-11-29. Buzz 를 접고 슬랙으로 옮긴다(사용자 결정). 기준 계획서 `PLAN-v2.md` 의 "메신저 + 에이전트" 부분을 이 문서가 대신한다.

## 1. 목표
- 대표와 박근수가 슬랙 채널에서 `@심다비서` 를 부르거나 DM 을 보내면, 회사 CEO 비서가 답한다.
- 거래처·현장·채널·청구는 ERP에서 조회한다. 등록 제안은 요청자가 확인하며 청구 발행은 지정된 ERP 대표가 결정한다.
- 봇은 99 서버(`ssh proxy-server`, macOS 12, Intel)에서 **슬랙 소켓 모드**로 상시 실행한다. 공개 주소·포트 개방이 필요 없다.
- 모델 호출은 **Claude API 키 우선, 크레딧 오류 때만 99 서버 프록시로 비상 전환**(사용자 결정 11-29).

## 2. 파일 (이 저장소 안)
| 파일 | 내용 |
|---|---|
| `server/slack/model.ts` | 모델 호출 라우터: 기본(API 키)·비상(프록시) 두 클라이언트, 크레딧 오류 판별, 30분 비상 유지 후 복귀 |
| `server/slack/erp-tools.ts` | 도구 정의(`Anthropic.Tool[]`)와 실행. ERP 거래처·채널·청구 조회와 변경 제안 |
| `server/slack/assistant.ts` | 시스템 프롬프트, 대화 맥락 → Claude 도구 루프 → 최종 글 |
| `server/slack/confirmations.ts` | 직원 연결 확인, 등록 제안·만료, 소켓 모드 버튼 처리 |
| `server/slack/approvals.ts` | 지정 대표 DM, 승인·반려 모달과 확인 DM 송달 |
| `server/slack/roles.ts` | 역할별 지시·도구와 채널 설정 파일 읽기 |
| `server/slack/bot.ts` | 실행 진입점. `@slack/socket-mode` 소켓 모드 + `@slack/web-api`, 이벤트 처리, 허용 목록, 중복 제거, 자리표시 글 → 답으로 교체 |
| `server/slack/*.test.ts` | `node:test` 단위 테스트(기존 `server/erp/tax-invoice-sync.test.ts` 방식). `npx tsx --test server/slack/*.test.ts` |
| `script/build-slack-bot.mjs` | esbuild 로 `server/slack/bot.ts` 를 `dist/slack-bot.mjs` 한 파일로 묶는다(node22, esm, 외부 의존 없이 전부 포함) |
| `docs/erp/slack-app-manifest.yml` | 슬랙 앱 생성용 매니페스트 |
| `package.json` | `@slack/socket-mode` 3.2.0, `@slack/web-api` 8.4.0 **설치 완료(정확한 버전)**. Bolt 는 Express 5 타입을 요구해 이 프로젝트(Express 4)와 충돌하므로 쓰지 않는다. `@anthropic-ai/sdk` 는 이미 있음(1.6.0) |

## 3. 슬랙 쪽 동작 (`bot.ts`)
- `new App({ token: SLACK_BOT_TOKEN, appToken: SLACK_APP_TOKEN, socketMode: true })`.
- 채널 멘션과 DM에 답한다. 공개·비공개 채널의 일반 메시지는 아래의 자동 응답 설정을 따른다.
- 봇 글, 자기 글, `subtype`이 있는 글(수정·삭제·입장 등)은 무시한다. 최근 500개 글의 채널 ID·타임스탬프와 이벤트 ID로 중복을 거른다.
- 허용 목록: `SLACK_ALLOWED_USER_IDS`(쉼표). 비어 있으면 워크스페이스 누구나. 목록 밖이면 아무 말 없이 무시하고 로그만 남긴다.
- **답 위치**: 채널 최상위에서 불렸으면 **최상위**에 답한다(스레드 아님, 사용자 요구). 스레드 안에서 불렸으면 그 스레드에 답한다. DM 은 DM 에 답한다.
- 먼저 `_확인 중…_` 자리표시 글을 올리고, 답이 나오면 `chat.update` 로 바꾼다. 실패하면 "지금 답을 만들지 못했습니다. 잠시 뒤 다시 불러 주세요." 로 바꾸고 원인은 로그에만 남긴다.
- 맥락: 스레드면 `conversations.replies`(최근 30개), 아니면 `conversations.history`(최근 15개). 사람 이름은 `users.info` 로 바꿔 넣고 프로세스 안에서 캐시한다. 맥락 글은 "이름: 내용" 줄로 만들어 사용자 메시지 앞에 붙인다. 봇 자신의 이전 답도 포함한다.
- 슬랙 글자 수 한도(약 3,900자)를 넘으면 잘라서 이어 올린다(같은 위치).

### 채널별 역할

봇을 채널에 초대한 뒤 `@simda-bot 채널 ID`라고만 쓰면 채널 ID와 현재 역할을 확인할 수 있다. 해당 ID를 봇 서버의 `~/simda-slack/channel-roles.json`에 넣는다. 다른 경로는 `SLACK_CHANNEL_ROLES_FILE`로 지정한다.

```json
{
  "C0CN3JYEUHX": {"role": "deposits", "autoReply": false},
  "C0CMV1KV4RY": {"role": "invoices", "autoReply": false},
  "C0123ABC": {"role": "payments", "autoReply": false},
  "C0456DEF": {"role": "clients", "autoReply": false}
}
```

- `ceo`는 기존 CEO 비서다. 설정 파일이 없거나 등록되지 않은 채널과 DM에서는 이 역할로 답한다.
- `invoices`는 세금계산서 담당이다. 거래처·청구 조회, 초안 등록과 승인 요청을 제공한다. 발행 요청은 한 번의 등록 확인으로 초안과 승인 요청을 함께 저장한다. 공급가액과 부가세 포함 금액이 불분명하면 줄별 계산 결과를 비교하고, 거래처·과세유형·작성일을 확인한다. 입금·미수 요청은 연결된 직원의 DM으로 이어간다. 공개 채널에는 DM 전환 안내만 남긴다.
- `payments`는 채널·결제 담당이다. `find_channels`로 판매 채널의 결제·정산·환불 정보와 관리자 링크를 확인하며 `find_bills`로 청구도 조회할 수 있다.
- `clients`는 거래처 담당이다. 위 예시의 `C0456DEF`를 ‘거래처’ 채널 ID로 바꿔 등록한다. ERP에서 거래처와 현장을 조회하며 방문 질문에는 사전 연락, 주차·출입 요령, 관리 유의사항을 먼저 안내한다. 청구는 ERP 청구 앱으로 안내하고 미수는 심다비서 DM으로 안내한다.
- `autoReply`가 `false`이면 채널에서 멘션할 때 답한다. `true`이면 허용된 사용자의 최상위 새 글에도 답한다. 스레드에서는 멘션해야 답한다.

- `deposits`는 입금 담당이다. 지정 비공개 입금 채널의 파일은 멘션과 `autoReply` 값에 관계없이 받는다. 텍스트 조회와 결과·버튼은 직원 DM에서 처리한다. DM의 후속 답변은 10분 동안 같은 입금 작업으로 이어진다. 기존 입금 스레드의 답글도 입금 담당이 처리한다. 봇은 입금 답변과 관련 사용자 글을 일반 대화 이력에서 제외한다. 입금 모델의 크레딧이 소진되면 DM에서 재시도를 안내한다. `find_deposits`는 입금만, `find_receivables`는 공급월별 미수를 조회한다. `create_bill_from_deposit`는 선택한 잔여 입금액·품목·수신처를 확인한 뒤 청구 초안과 수납 연결을 등록하고 대표에게 승인을 요청한다.

### 99 서버 입금 기능 반영

1. ERP 묶음 3 코드를 먼저 반영한다. SQL은 적용된 PHASE1C-01·02를 그대로 사용한다. 슬랙 자료의 출처·파일 ID·해시와 캡처 대조 결과는 가져오기 묶음에 기록한다. 대표 검수 중인 캡처의 `source_kind=paste`는 OCR 결과가 표 텍스트로 파싱되었음을 뜻한다. 검수 스냅숏에 실제 출처 `source.kind=image`와 파일 ID가 남는다.
2. Slack 앱에 매니페스트를 반영하고 **워크스페이스에 앱을 재설치**한다. `files:read`는 비공개 원본 다운로드, `groups:read`는 다운로드 전 채널의 실제 비공개·외부 공유 여부를 확인하는 데 쓴다. 기존 `message.groups` 구독과 `im:write`를 사용한다. 봇 초대와 채널 멤버(대표·재무 담당)를 확인한다.
3. 위 채널 항목을 99 서버의 역할 파일에 추가하고 빌드한 `dist/slack-bot.mjs`를 교체·재시작한다. 기존 `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, `ERP_BOT_TOKEN`, `ERP_BASE_URL`, `ANTHROPIC_API_KEY` 및 허용 직원 설정을 사용한다. ERP 서버에 `ERP_SLACK_TEAM_ID`를 설치된 워크스페이스 ID(슬랙 주소의 `T…`, 봇 `auth.test`의 `team_id`)로 지정한다. 봇은 조회·가져오기·입금 청구 요청에 설치 팀 ID를 보내며 ERP가 이를 검사한다. 입금액과 조회 기간은 POST 본문에 담는다. ERP는 기존 `SESSION_SECRET`으로 10분 확인표를 보호한다.
4. 캡처는 기본 꺼짐이다. 운영자가 Claude의 금융 캡처 처리·보관 조건을 확인한 뒤 99 서버에 `SLACK_BANK_VISION_ENABLED=true`를 설정하고 재시작한다. 사용자는 표만 잘라 계좌번호·개인정보를 직접 가린 뒤 DM에서 가림을 확인한다. 원본 2 MiB 이내 PNG/JPEG를 메타데이터 제거 후 기본 Claude 경로로 한 번 추출한다. 별도 도구·대화 이력·비상 프록시는 사용하지 않는다. CSV/XLSX는 ERP 파서로만 보낸다. 공개 링크가 있거나 다른 채널에도 공유된 파일은 업로더에게 공개 링크·공유본을 정리하고 다시 올리도록 안내한다.
5. 캡처의 첫 거래일과 마지막 거래일은 올린 사람이 원본에서 읽어 DM에서 선택한다. 기간을 생략하거나 추출된 거래일·시작 잔액을 같은 계좌 원장과 대조할 수 없으면 대표가 원본을 확인해야 한다. 검수 요청이 접수되면 슬랙에 연결된 대표에게 DM으로 검수 대기 목록을 안내한다.
6. 가상 자료로 올린 직원의 DM 미리보기와 취소·확정, 대표 검수, 반려 후 미배분 복원을 확인한다. 원장에는 사람의 확인 뒤 기록한다. 낯선 머리글은 ERP 입금 앱에서 열을 지정한다. ERP에는 원본 파일을 보관하지 않으며, Slack 원본은 채널 멤버가 열 수 있다. 업로더 삭제 또는 워크스페이스의 최단 보존 정책을 적용한다.

## 4. 모델 라우터 (`model.ts`)
- 기본: `new Anthropic({ apiKey: ANTHROPIC_API_KEY })`, 모델 `SLACK_BOT_MODEL`(기본 `claude-opus-5-5`).
- 비상: `new Anthropic({ apiKey: PROXY_API_KEY, baseURL: PROXY_BASE_URL })`(기본 `http://127.0.0.1:8317`), 모델 `SLACK_BOT_FALLBACK_MODEL`(기본 `claude-sonnet-5-5`). 프록시 설정이 없으면 비상 전환 없이 오류를 그대로 낸다.
- 비상 전환 조건(**크레딧 오류만**), SDK 타입 오류로 판별한다:
  1. `Anthropic.APIError` 이고 `status === 402`(`billing_error`)
  2. `status === 429` 이고 본문 `error.details.error_code === "enforced_spend_limit_reached"`(월 지출 한도)
  3. `status === 400` 이고 메시지에 `credit balance` 가 들어 있음(크레딧 부족 400 — 이 경우만 문자열 비교를 허용, 주석으로 이유 남김)
- 그 밖의 오류(일반 429·529·5xx·네트워크)는 전환하지 않는다. SDK 기본 재시도(`maxRetries` 2)에 맡긴다.
- 전환하면 30분(`now()` 주입 가능하게) 동안 비상만 쓰고, 지나면 다시 기본부터 시도한다. 전환·복귀를 로그로 남긴다.
- 테스트: 세 가지 크레딧 오류는 전환, 일반 429·529 는 전환 안 함, 30분 뒤 복귀, 프록시 설정 없으면 전환 안 함.

## 5. Claude 호출 (`assistant.ts`)
- `client.messages.stream({...}).finalMessage()` 로 부르는 **수동 도구 루프**(도구 실행이 우리 쪽이라). 최대 6회 왕복.
- `max_tokens: 8000`. Opus 5.5 는 생각이 항상 켜져 있으니 `thinking` 은 보내지 않는다(비상 모델 sonnet 도 생략). `budget_tokens` 금지.
- `stop_reason` 처리: `end_turn` → 끝, `refusal` → 도구 실행 없이 끝, `max_tokens` 에서 도구 입력이 잘렸으면 실행하지 않고 오류, `tool_use` → 실행 후 `tool_result` 로 이어감, `pause_turn` → 그대로 다시 보냄.
- 도구 입력은 실행 전에 직접 검사한다(문자열 길이·날짜 형식·허용 값). 잘못되면 `is_error: true` 결과로 돌려준다.
- 시스템 프롬프트(한국어):
  - 너는 주식회사 에스아이엠지오(브랜드 심다·심고)의 CEO 비서다. 대표와 박근수를 돕는다. 결론부터 짧게, 존댓말로.
  - 숫자·거래처·청구는 반드시 도구로 확인하고 답한다. 모르면 모른다고 한다. 지어내지 않는다.
  - 슬랙 서식(mrkdwn)으로 쓴다: 굵게 `*글*`, 목록 `•`, 표 대신 줄바꿈 목록.
  - 회사 고정 정보: 판매 채널과 결제·정산 — simgo.kr(카페24 쇼핑몰, 토스페이먼츠, 국민은행), simda.me(판매 플랫폼, 페이플, 국민은행), dalgung.com(운세, 나이스페이, 농협), simda.kr(공식 홈페이지, 결제 없음). 국민은행 계좌는 1개. **계좌번호는 절대 쓰지 않는다.**
  - 지정 대표가 승인하면 ERP 서버가 발행 모드를 확인한다. `ERP_TAX_ISSUE_MODE=erp`에서 발행을 시도하며, 다른 모드에서는 승인된 청구가 발행 대기로 남는다.
- 시스템 프롬프트에 `cache_control` 은 넣지 않는다(짧음).

## 6. ERP 조회 도구 (`erp-tools.ts`)
1. `find_bills`는 `GET /api/erp/bot/bills`를 호출한다. `X-ERP-Slack-User-Id`에는 Slack 이벤트의 사용자 ID가 들어간다. 거래처명·작성일 범위·발행 상태·업무 상태·미발행 여부와 건수(기본 20, 최대 50)로 조회한다. 결과에는 세 금액, 과세유형, 발행·업무 상태, 최근 결재 상태와 승인번호 유무가 포함된다.
2. `find_customers`는 거래처명 일부(2~100자)로 ERP에서 최대 20곳을 찾는다. 사업자 정보, 상태와 구분, 청구 방식과 월 관리비, 입금자명, 담당자와 연락처, 주소, 메모, 현장별 방문 정보를 반환한다. 보관된 거래처와 현장은 제외한다.
3. `client_summary`는 입력 없이 전체 거래처 수와 상태별·구분별·방문 주기별 거래처 수를 조회한다. CEO 비서와 거래처 담당이 사용할 수 있다. 거래처가 여러 구분이나 방문 주기에 해당하면 각 항목에 한 번씩 센다. 구분이나 주기가 없는 거래처도 전체 수에 포함된다.
4. `find_channels`는 ERP의 판매 채널 정보를 조회한다. ERP 조회에는 `ERP_BOT_TOKEN`을 쓰고 서버 주소는 `ERP_BASE_URL`로 지정할 수 있다.
- 청구 도구는 연결된 직원의 DM과 역할 설정에 등록된 비공개 `ceo`·`payments`·`invoices` 채널에서 사용한다. 초안과 승인 요청은 거래처·수신처·유형·세 금액·중복 경고를 확인한 뒤 10분 안에 등록한다.
- 11-30 사용자 결정에 따라 세금계산서 담당(`invoices`)으로 지정한 채널은 공개여도 허용한다. 공개 채널에 표시된 청구 내용은 워크스페이스 구성원에게 보일 수 있다.
- 웹이나 슬랙에서 결재를 요청하면 봇이 시작 시점과 15초 간격으로 미송달 목록을 조회한다. 지정 대표의 DM 위치를 ERP에 기록한 뒤 결정 버튼을 붙인다. 반려와 자기승인은 사유를 입력한다. 승인 확인 DM과 웹 승인함의 송달 상태는 재시작 뒤에도 ERP 원장을 기준으로 복구한다.

## 7. 99 서버 환경 변수

필수 값은 `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`(connections:write), `ANTHROPIC_API_KEY`, ERP 웹 서버와 같은 `ERP_BOT_TOKEN`이다. `ERP_BASE_URL`의 기본값은 `https://simda.kr`이다. `NOTION_TOKEN`은 99 서버 봇에서 제거할 수 있다. 노션 이관기·기존 노션 발행 작업은 자체 설정을 사용한다.

기존 선택 설정은 `SLACK_ALLOWED_USER_IDS`, `SLACK_CHANNEL_ROLES_FILE`, `SLACK_BOT_MODEL`, `PROXY_BASE_URL`, `PROXY_API_KEY`, `SLACK_BOT_FALLBACK_MODEL`이다. 허용 목록을 사용하면 요청 직원과 지정 대표를 포함한다.
- 시작할 때 필수 값이 없으면 어떤 값이 빠졌는지만 말하고 종료한다(값은 출력하지 않는다).
- 로그에는 메시지 본문·토큰을 남기지 않는다. 남기는 것: 이벤트 종류, 사용자 ID, 사용한 경로(기본/비상), 모델, 입력·출력 토큰 수, 걸린 시간, 오류 종류.

## 8. 슬랙 앱 매니페스트 (`docs/erp/slack-app-manifest.yml`)
- 이름 `심다비서`, 봇 표시 이름 `심다비서`, `socket_mode_enabled: true`, `interactivity.is_enabled: true`.
- 봇 권한: `app_mentions:read`, `chat:write`, `channels:history`, `groups:history`, `im:history`, `im:read`, `im:write`, `users:read`.
- 봇 이벤트는 `app_mention`, `message.im`, `message.channels`, `message.groups`다. App Home 의 메시지 탭 켜기(DM 가능).

## 9. 배포 (Claude 가 직접, 아스트라는 하지 않음)
1. `node script/build-slack-bot.mjs` → `dist/slack-bot.mjs`.
2. 99 서버 `~/simda-slack/` 에 복사, node 는 `~/node-v22.22.2-darwin-x64/bin/node`.
3. 비밀값은 사용자가 99 서버에서 `read -s` 로 직접 넣는다(대화창에 붙이지 않음).
4. launchd `com.simda.slack-bot`(KeepAlive, 로그 `~/Library/Logs/simda-slack-bot.log`).

## 봇이 ERP 에 쓰기 (구현됨)

- 거래처 담당은 거래처·현장의 추가, 수정, 보관과 활동 메모를 제안한다. 채널·결제 담당은 채널 정보 수정과 활동 메모를 제안한다. CEO 비서는 두 범위를 모두 사용할 수 있다.
- 봇이 연결된 직원과 변경 내용을 확인 메시지에 표시한다. 요청자가 10분 안에 **등록**을 눌러야 저장한다. **취소**하면 제안을 폐기한다. 중복 클릭은 한 번만 처리하며 봇을 재시작하면 대기 중인 제안은 만료된다.
- ERP는 저장 시 봇 토큰과 직원 연결·활성·잠금 상태를 확인한다. 웹과 같은 입력 검사와 저장 함수를 거치며 활동 기록에는 직원과 `via: slack`이 남는다.
- 1B 교체 순서는 운영 `PHASE1B-03.sql` 적용, ERP 서버 반영, 99 서버 봇 교체·재시작이다. 운영 앱에서 저장소 매니페스트의 Socket Mode·Interactivity·기존 권한을 확인하고 ERP **설정 › 직원**에서 요청자와 지정 대표의 Slack 멤버 ID를 연결한다.
