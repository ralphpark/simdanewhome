# 심다 슬랙 비서 봇 — 설계·구현 지시서

작성 2026-11-29. Buzz 를 접고 슬랙으로 옮긴다(사용자 결정). 기준 계획서 `PLAN-v2.md` 의 "메신저 + 에이전트" 부분을 이 문서가 대신한다.

## 1. 목표
- 대표와 박근수가 슬랙 채널에서 `@심다비서` 를 부르거나 DM 을 보내면, 회사 CEO 비서가 답한다.
- 답은 ERP 데이터(지금은 노션 청구·거래처, 나중에 수파베이스 ERP 표)를 **읽어서** 근거 있게 한다. 1단계는 읽기 전용이다. 쓰기(발행 승인 등)는 넣지 않는다.
- 봇은 99 서버(`ssh proxy-server`, macOS 12, Intel)에서 **슬랙 소켓 모드**로 상시 실행한다. 공개 주소·포트 개방이 필요 없다.
- 모델 호출은 **Claude API 키 우선, 크레딧 오류 때만 99 서버 프록시로 비상 전환**(사용자 결정 11-29).

## 2. 파일 (이 저장소 안)
| 파일 | 내용 |
|---|---|
| `server/slack/model.ts` | 모델 호출 라우터: 기본(API 키)·비상(프록시) 두 클라이언트, 크레딧 오류 판별, 30분 비상 유지 후 복귀 |
| `server/slack/erp-tools.ts` | 도구 정의(`Anthropic.Tool[]`)와 실행. ERP 거래처·채널과 노션 청구 조회 |
| `server/slack/assistant.ts` | 시스템 프롬프트, 대화 맥락 → Claude 도구 루프 → 최종 글 |
| `server/slack/roles.ts` | 역할별 지시·도구와 채널 설정 파일 읽기 |
| `server/slack/bot.ts` | 실행 진입점. `@slack/socket-mode` 소켓 모드 + `@slack/web-api`, 이벤트 처리, 허용 목록, 중복 제거, 자리표시 글 → 답으로 교체 |
| `server/slack/*.test.ts` | `node:test` 단위 테스트(기존 `server/erp/tax-invoice-sync.test.ts` 방식). `npx tsx --test server/slack/*.test.ts` |
| `script/build-slack-bot.mjs` | esbuild 로 `server/slack/bot.ts` 를 `dist/slack-bot.mjs` 한 파일로 묶는다(node22, esm, 외부 의존 없이 전부 포함) |
| `docs/erp/slack-app-manifest.yml` | 슬랙 앱 생성용 매니페스트 |
| `package.json` | `@slack/socket-mode` 3.2.0, `@slack/web-api` 8.4.0 **설치 완료(정확한 버전)**. Bolt 는 Express 5 타입을 요구해 이 프로젝트(Express 4)와 충돌하므로 쓰지 않는다. `@anthropic-ai/sdk` 는 이미 있음(1.6.0) |

새 파일 수는 이 표를 넘기지 않는다. 기존 `server/erp/notion-client.ts` 의 노션 요청 방식(Notion-Version `2025-09-03`, `/v1/data_sources/{id}/query`, 429 재시도)을 재사용한다. 필요하면 요청 함수만 내보내고 새로 만들지 않는다.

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
  "C0123ABC": {"role": "payments", "autoReply": false},
  "C0456DEF": {"role": "clients", "autoReply": false}
}
```

- `ceo`는 기존 CEO 비서다. 설정 파일이 없거나 등록되지 않은 채널과 DM에서는 이 역할로 답한다.
- `payments`는 채널·결제 담당이다. `find_channels`로 판매 채널의 결제·정산·환불 정보와 관리자 링크를 확인하며 `find_bills`로 청구도 조회할 수 있다.
- `clients`는 거래처 담당이다. 위 예시의 `C0456DEF`를 ‘거래처’ 채널 ID로 바꿔 등록한다. ERP에서 거래처와 현장을 조회하며 방문 질문에는 사전 연락, 주차·출입 요령, 관리 유의사항을 먼저 안내한다. 청구·미수는 “1B·1C 단계에서 연결 예정”이라고 답한다.
- `autoReply`가 `false`이면 채널에서 멘션할 때 답한다. `true`이면 허용된 사용자의 최상위 새 글에도 답한다. 스레드에서는 멘션해야 답한다.

설정을 바꾼 뒤에는 봇을 재시작한다. 자동 응답 이벤트를 받으려면 변경된 매니페스트를 적용하고 Slack 앱을 워크스페이스에 재설치한다.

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
  - 세금계산서는 볼타로 발행되며, 노션 청구의 '발행 요청'을 켜면 매일 오전 9시에 발행된다.
- 시스템 프롬프트에 `cache_control` 은 넣지 않는다(짧음).

## 6. ERP 도구 (`erp-tools.ts`, 읽기 전용)
1. `find_bills` — 청구 조회. 입력: `status?`(미요청|발행 중|발행 완료|실패), `customer?`(거래처명 일부), `from?`/`to?`(YYYY-MM-DD, 계산서 발행일), `limit?`(기본 20, 최대 50). 출력: 청구 번호, 거래처명, 품목, 공급가액, 계산서 발행일, 발행 상태, 승인번호 있음/없음. 청구 데이터 소스 `BILLING_DATA_SOURCE_ID`, 칸 이름은 `server/erp/notion-schema.ts` 의 `BILL`.
2. `find_customers`는 거래처명 일부(2~100자)로 ERP에서 최대 20곳을 찾는다. 사업자 정보, 상태와 구분, 청구 방식과 월 관리비, 입금자명, 담당자와 연락처, 주소, 메모, 현장별 방문 정보를 반환한다. 보관된 거래처와 현장은 제외한다.
3. `client_summary`는 입력 없이 전체 거래처 수와 상태별·구분별·방문 주기별 거래처 수를 조회한다. CEO 비서와 거래처 담당이 사용할 수 있다. 거래처가 여러 구분이나 방문 주기에 해당하면 각 항목에 한 번씩 센다. 구분이나 주기가 없는 거래처도 전체 수에 포함된다.
4. `find_channels`는 ERP의 판매 채널 정보를 조회한다. ERP 조회에는 `ERP_BOT_TOKEN`을 쓰고 서버 주소는 `ERP_BASE_URL`로 지정할 수 있다.
- 거래처 관계 이름은 청구의 거래처 relation id 로 페이지를 읽어 채운다(한 번 부를 때 최대 20개, 캐시).
- 결과는 짧은 JSON 문자열로 돌려준다. 노션 오류는 메시지만 담아 `is_error` 로 돌려준다(토큰 노출 금지).

## 7. 환경 변수 (99 서버 `~/simda-slack/.env`, 권한 600)
`SLACK_BOT_TOKEN`(xoxb-), `SLACK_APP_TOKEN`(xapp-, connections:write), `ANTHROPIC_API_KEY`, `SLACK_BOT_MODEL`(선택), `PROXY_BASE_URL`·`PROXY_API_KEY`·`SLACK_BOT_FALLBACK_MODEL`(선택), `NOTION_TOKEN`, `SLACK_ALLOWED_USER_IDS`(선택).
- 시작할 때 필수 값이 없으면 어떤 값이 빠졌는지만 말하고 종료한다(값은 출력하지 않는다).
- 로그에는 메시지 본문·토큰을 남기지 않는다. 남기는 것: 이벤트 종류, 사용자 ID, 사용한 경로(기본/비상), 모델, 입력·출력 토큰 수, 걸린 시간, 오류 종류.

## 8. 슬랙 앱 매니페스트 (`docs/erp/slack-app-manifest.yml`)
- 이름 `심다비서`, 봇 표시 이름 `심다비서`, `socket_mode_enabled: true`, `interactivity` 없음.
- 봇 권한: `app_mentions:read`, `chat:write`, `channels:history`, `groups:history`, `im:history`, `im:read`, `im:write`, `users:read`.
- 봇 이벤트는 `app_mention`, `message.im`, `message.channels`, `message.groups`다. App Home 의 메시지 탭 켜기(DM 가능).

## 9. 배포 (Claude 가 직접, 아스트라는 하지 않음)
1. `node script/build-slack-bot.mjs` → `dist/slack-bot.mjs`.
2. 99 서버 `~/simda-slack/` 에 복사, node 는 `~/node-v22.22.2-darwin-x64/bin/node`.
3. 비밀값은 사용자가 99 서버에서 `read -s` 로 직접 넣는다(대화창에 붙이지 않음).
4. launchd `com.simda.slack-bot`(KeepAlive, 로그 `~/Library/Logs/simda-slack-bot.log`).

## 10. 하지 않는 것 (1단계)
- 쓰기 도구(청구 수정·발행 승인), 슬랙 버튼·승인 흐름, 대화 저장 DB, 여러 에이전트 분담, 웹훅 방식(버셀) — 필요해지면 2단계에서.

## 봇이 ERP 에 쓰기 (11-29 사용자 요청, 다음 작업)
모든 채널의 봇이 ERP 를 직접 고칠 수 있게 한다. 방식(사용자가 설명을 듣고 정함):
- **저장 전 확인 버튼**: 봇이 바꿀 내용을 요약하고 [등록]/[취소] 버튼을 올린다. 요청한 사람만 누를 수 있고 10분 뒤 무효. 같은 버튼을 두 번 눌러도 한 번만 저장(멱등 키). 슬랙 앱에 interactivity(소켓 모드)를 켜고 재설치 필요.
- **쓸 수 있는 사람**: ERP 직원 계정과 연결된 슬랙 사용자만(`erp_staff.slack_user_id`, 설정 › 직원에서 대표가 지정). 나머지는 조회만. 활동 기록에 그 직원 이름과 `via: slack` 으로 남긴다.
- **검사**: 웹과 같은 zod 검사(계좌번호 차단·사업자번호 등). 지우기 없음, 보관만.
- **역할별 쓰기 도구**: clients(거래처·현장 추가·수정·보관, 메모), payments(채널 정보 수정, 메모), ceo(전부). 새 앱(1B 청구 등)이 생기면 같은 방식으로 추가.
- **ERP 쪽**: `/api/erp/bot/*` 에 쓰기 경로를 두되 요청마다 슬랙 사용자 ID 를 받아 직원으로 바꾼 뒤 그 직원 권한으로 처리한다. 연결 안 된 사용자는 403.
- 채널 글에 숨은 지시로 봇이 쓰기를 시도해도, 사람이 버튼을 누르기 전에는 아무것도 저장되지 않는다.
