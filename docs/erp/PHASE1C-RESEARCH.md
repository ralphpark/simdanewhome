# ERP 1C 조사 — 입금·미수·예치금

작성 2026-11-30. 설계가 아니라 조사다. 코드는 수정하지 않았다. 페이플·슬랙·국민은행 API는 호출하지 않았고, `.env`와 비밀 파일은 읽지 않았다. 공개 문서에서 칸·필드·한도를 확인하지 못한 항목은 **확인 필요**다.

기준 코드는 `package.json`(잠금 파일의 `@anthropic-ai/sdk` 1.6.0), `server/slack/bot.ts`의 `classifyEvent`, `server/slack/model.ts`, `docs/erp/slack-app-manifest.yml`이다. 같은 시각에 설계 초안은 [PHASE1C-DESIGN.md](PHASE1C-DESIGN.md)로 따로 쓰인다. 이 문서는 그 파일을 고치지 않는다.

## 1. 국민은행 거래내역 내려받기

법인 계좌의 조회 화면은 KB기업뱅킹(obiz.kbstar.com)의 조회 → 거래내역조회다. 기업뱅킹 이용가이드는 거래내역조회·이체내역일괄조회가 된다고만 적고, 저장 파일의 종류·머리글·칸 이름·인코딩은 적지 않는다. 기업뱅킹은 조회 화면용으로 X-Grid를 설치하게 한다. X-Grid가 어떤 파일로 내보내는지 공개 문서는 없다.

그래서 아래는 전부 **확인 필요**다. 법인 인터넷뱅킹에서 받은 파일 1개로 확정하기 전에는 파서를 고정하지 않는다.

| 항목 | 기업·법인 인터넷뱅킹 | 개인 인터넷뱅킹 |
|---|---|---|
| 파일 종류 (xls / xlsx / csv / txt) | 확인 필요 | 확인 필요. 2023년 이용 후기는 조회 → 거래내역조회 하단의 저장이 엑셀 파일이라고만 한다. 확장자·바이너리 형식은 없다. |
| 머리글 행 위치 | 확인 필요 | 확인 필요 |
| 칸 이름 (거래일시, 적요, 보낸분/받는분, 입금액, 출금액, 잔액, 거래점) | 확인 필요 | 확인 필요. 화면 검색 조건에 입금·출금, 금액, 보낸 분/받는 분, 송금메모가 있다는 후기만 있다. |
| 날짜·시각 형식 | 확인 필요 | 확인 필요 |
| 인코딩 (UTF-8 / CP949) | 확인 필요 | 확인 필요 |
| 머리말에 계좌번호·예금주 | 확인 필요 | 확인 필요 |

기업과 개인이 같은 파일이라고 단정하지 않는다. 개인 후기의 메뉴 경로와 기업 가이드의 메뉴 이름이 다르고, 기업 쪽은 X-Grid가 있다.

공개 문서에서 확인한, 파일은 아니지만 짝 맞추기에 쓰는 표시 규칙은 이렇다.

- 개인 이체 도움말: 내 통장 표시는 7자, 받는 분 통장 표시는 10자다. 특수문자는 오류가 날 수 있어 한글·영문·숫자를 안내한다. 적립식·신탁은 받는 분 표시와 관계없이 출금 계좌 예금주로 찍힐 수 있다. 법인 이체 화면의 글자 수 한도는 **확인 필요**다. 출처는 개인 도움말 페이지다.
- 기업 입출금 자동통지(SMS·팩스)의 항목은 일시, 계좌번호 일부, 송금인 또는 수취인 성명, 입출금 금액, 잔액이다. 예시는 `[KB]7/10 16:40` 다음 줄에 마스킹된 계좌, 이름, `1,000,000 입금`, `잔액 50,000`이다. 이자·원천징수 세금은 통지에서 빠진다. 센터컷(지로, CMS, FBS, 계좌간 자동이체, 가맹점대금 입금 등)은 통지 범위 설정에 따라 빠질 수 있다. 이것은 엑셀 칸이 아니다.
- 타행으로 10억 원을 넘기면 받는 분 통장에 10억 단위로 나뉘어 입금될 수 있다. 법인 한도 안내의 1회 10억과 맞닿은 주의다. 심다 매출 규모에서 해당할 가능성은 낮고, 합산 규칙에서만 기억하면 된다.

다건이체 업로드용 엑셀(은행코드, 입금계좌, 금액, 입금통장 인자 10자리, 출금통장 인자 7자리)은 돈을 보낼 때 은행이 받는 양식이다. 거래내역 내려받기 양식이 아니다.

설계에 넣기 전에 직원이 법인 계좌에서 내려받은 파일 1개를 샘플로 남긴다. 확인할 것은 확장자, 파일 앞 바이트(진짜 xlsx의 `PK`, 구형 xls의 OLE, HTML로 저장된 xls의 `<`), 머리글이 몇 행인지, 계좌번호가 본문 위에 있는지, 금액이 숫자인지 문자열인지, 빈 입금액과 0의 구분, 출금의 부호다.

## 2. 화면 캡처와 Claude 비전

슬랙 봇의 기본 모델은 `claude-opus-5-5`, 폴백은 `claude-sonnet-5-5`다 (`server/slack/model.ts`). 둘 다 이미지 입력을 받는다. 설치된 SDK는 `@anthropic-ai/sdk` 1.6.0이다. 메시지의 `image` 블록(base64)은 이 계열 SDK로 보낼 수 있다. Files API의 `file_id`를 1.6.0이 그대로 지원하는지는 **확인 필요**다. 입금 캡처는 한 번 읽고 버리므로 base64면 된다.

공식 비전 가이드에서 이 업무에 해당하는 한계는 다음과 같다. 출처는 platform.claude.com의 Vision 문서다.

- 형식은 JPEG, PNG, GIF, WebP다. 애니메이션 GIF는 첫 프레임만 본다. 슬랙이 주는 HEIC나 PDF 캡처는 그대로 넣지 못한다.
- 이미지 한 장의 변은 8000px 이하다. Claude API에서 base64 기준 한 장은 10MB, 요청 전체는 128MB다.
- 요청에 이미지가 20장을 넘으면 모든 이미지의 변이 더 작은 한도(문서가 말하는 many-image 한도, 안전하게 가려면 변 3000px 이하)를 넘을 때 거절된다. 통장 캡처를 여러 장 붙일 때 이 한도를 먼저 본다.
- API 기준 이미지 수는 200k 컨텍스트 모델이 요청당 100장, 그 외 모델이 600장이다. opus-5-5가 어느 쪽인지는 **확인 필요**다. 실무 상한은 20장으로 두는 편이 안전하다.
- 모델은 이미지를 28×28 패치로 센다. Claude 4.7 이후(opus-5-5가 이 구간에 해당)는 긴 변 2576px, 시각 토큰 4784에서 자른 뒤 처리한다. 1920×1080은 그대로 두고, 그보다 큰 화면 캡처는 비율을 유지한 채 줄어든다. 줄어들면 표의 작은 숫자가 흐려진다.
- 공식 한계로 숫자 개수 세기가 어긋날 수 있고, 200px 미만·회전·저화질에서 환각이 난다. 고위험 결과는 사람이 확인하라고 적혀 있다. 금액이 그 경우에 해당한다.
- 이미지는 메타데이터를 읽지 않는다. 찍힌 시각은 표 안의 거래일시로만 얻는다.

표 추출에서 따로 막을 오류는 이렇다.

- 천 단위 쉼표와 소수점을 지우거나 한 칸 옮긴다. `1,250,000`이 `125000`이나 `12,500,00`이 될 수 있다. 금액은 정수 원으로만 받고, 쉼표를 제거한 뒤 잔액 연쇄로 검산한다. 직전 잔액 + 입금 − 출금 = 이번 잔액이 아니면 그 행은 자동 반영하지 않는다.
- 출금이 음수, 빨간 글씨, 별도 칸, 괄호 중 무엇으로 보이는지 캡처마다 다르다. 한 칸에 부호가 있으면 입금 칸과 출금 칸을 동시에 채우지 않는다.
- 스크롤에 잘린 행은 금액을 반만 읽는다. 행 높이가 잘렸거나 마지막 행의 아랫선이 없으면 그 행은 버린다.
- 여러 장은 `Image 1`, `Image 2`처럼 라벨을 붙여 한 요청에 넣되, 장 사이 겹친 행은 거래일시·적요·금액·잔액이 같으면 한 건으로 본다. 순서가 바뀌면 잔액 연쇄가 깨지므로, 사람이 장 순서를 확정하기 전에는 저장하지 않는다.
- 슬랙 미리보기(`thumb_360` 등)는 리사이즈라 숫자를 잃는다. 원본 `url_private`만 쓴다.
- 프롬프트는 표를 JSON으로만 받게 하고, 빈 칸은 null, 확신 없는 칸은 별도 플래그로 받게 한다. 모델이 채운 값을 확정 분개로 쓰지 않는다.

사람 확인은 생략하지 않는다. 비전 결과는 초안이다. 직원이 행 수, 입금 합, 첫 잔액, 마지막 잔액을 화면과 맞춰 승인한 뒤에만 미수 짝을 제안한다. 엑셀이 있으면 캡처보다 엑셀을 우선한다.

## 3. 이 저장소에서 엑셀을 읽을 수 있는가

`package.json`의 dependencies와 devDependencies에 `xlsx`, `exceljs`, `sheetjs`, `csv-parse`, `papaparse`, `iconv-lite`가 없다. Node 표준 라이브러리만으로 xls·xlsx 바이너리를 읽지 못한다. CSV·TSV·HTML 표는 텍스트로 읽을 수 있으나, 한글 은행 파일이 CP949이면 UTF-8 기본 디코더가 깨뜨린다. 인코딩 변환 라이브러리도 없다.

후보와 주의는 다음과 같다.

| 후보 | 읽는 형식 | 주의 |
|---|---|---|
| [exceljs](https://www.npmjs.com/package/exceljs) (공개 npm, MIT) | xlsx (Office Open XML). 구형 BIFF `.xls`는 대상이 아니다. | 스타일까지 읽어 통장 파서치고는 크다. zip 폭탄·엔티티 확장에 대한 상한(파일 크기, 행 수)을 코드에서 둔다. 수식 실행은 하지 않는다. 공식 배포가 npm에 있다. |
| SheetJS Community `xlsx` | xls, xlsx, csv, HTML 표까지 넓다. 한국 은행이 HTML을 `.xls`로 저장하는 경우에 맞을 수 있다. KB가 그 방식인지는 **확인 필요**. | 공개 npm의 마지막 버전은 0.18.5다. 0.19.2까지 CVE-2023-30533(프로토타입 오염), 이후 권고에 CVE-2024-22363(ReDoS)가 있다. 수정본 0.19.3·0.20.3은 npm 공식 레지스트리에 없고 `https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz` 같은 시트JS CDN tarball이다. `npm i xlsx`는 취약 버전을 받는다. npm에 다시 올린 비공식 미러는 공급망이 다르다. |
| 표준 라이브러리 + 인코딩 변환 | csv, txt, HTML 표 | KB 파일이 이 셋 중 무엇인지 **확인 필요**. 맞으면 의존성을 하나(인코딩)로 끝낼 수 있다. |

설계 순서 제안은 이렇다. 샘플 파일의 매직 바이트를 본 뒤, xlsx면 exceljs, 구형 xls나 HTML-xls면 시트JS 0.20.3을 CDN tarball로 고정한다. 둘 다 수식을 평가하지 않고, 시트 수·행 수·압축 해제 크기에 상한을 둔다. `__proto__` 같은 키는 버린다. 파서는 서버에서만 돌리고, 슬랙에서 받은 파일을 신뢰하지 않는다.

## 4. 페이플 정산과 예치금

문서 트리는 docs.payple.kr이다. 2026-10-02 이전 페이지는 상단에 최신이 `/v2`라고 적혀 있다. 4.1·4.2의 호스트와 잔액 필드는 2026-11-30에 v2 원문과 같다. 실 API는 호출하지 않았다.

사용자 답: 정산금은 국민은행 통장으로 자동으로 들어오지 않는다. 페이플 계정에 쌓이고, 필요할 때 출금을 요청해 꺼낸다. 이 잔액의 공개 API는 4.2의 Hub `remain_amt`다. 4.1은 건별 정산 예정액 목록이다. v2 목차(`https://docs.payple.kr/llms.txt`)에 이 둘 말고 예치 잔액을 돌려주는 API는 없다. 꺼내기·이력·승인 이유는 4.3이다.

### 4.1 국내 정산내역 조회 — 정산 대기(가맹점 정산금)

결제 건별로, 정산일에 반영할 금액을 조회한다. 고객이 미리 넣어 둔 선불 예치가 아니다. 카드·간편결제 승인액에서 수수료를 뺀 뒤, 계약된 정산 주기(결제일 + N 영업일)에 잡히는 정산금이다. 이 목록을 더해도 예치 잔액이 되지 않고, 국민은행 입금과 바로 짝이 되지도 않는다. 통장에 들어오는 것은 4.3의 출금 이체다.

인증은 OAuth가 아니다. 파트너 인증을 먼저 하고, 그 결과로 조회한다.

| 단계 | 테스트 | 운영 |
|---|---|---|
| 파트너 인증 | `POST https://democpay.payple.kr/php/auth.php` | `POST https://cpay.payple.kr/php/auth.php` |
| 정산내역 조회 | `POST https://democpay.payple.kr/php/SettlementAct.php` | `POST https://cpay.payple.kr/php/SettlementAct.php` |

공통 헤더는 `Content-Type: application/json`, `Cache-Control: no-cache`, `Referer`다. Referer는 페이플에 등록한 가맹점 도메인과 같아야 한다. 다르면 `AUTH0004`다.

인증 본문은 `cst_id`, `custKey`, `PCD_SETTLEMENT_FLAG: "Y"`다. 한 번 인증하면 30분 안에 조회한다. 조회 본문은 인증이 돌려준 `PCD_CST_ID`, `PCD_CUST_KEY`, `PCD_AUTH_KEY`에 `PCD_SETTLEMENT_FLAG: "Y"`, `PCD_START_DATE`, `PCD_END_DATE`(`YYYY-MM-DD`), `PCD_LIMIT`(예시 100)를 넣는다. 기간은 정산일 기준 최대 31일이다.

페이지는 `PCD_HAS_MORE`가 true이면 응답의 `PCD_LASTKEY`를 다음 요청에 그대로 넣는다. 디코딩하거나 고치지 않는다. false이면 끝이다. 첫 요청에는 `PCD_LASTKEY`를 생략한다.

성공 응답은 `PCD_PAY_RST: success`, `PCD_PAY_CODE: PSTL0000`이고 본문은 `PCD_DATA.PCD_CONTENT[]`다. 행 필드는 다음과 같다.

| 필드 | 의미 |
|---|---|
| `PCD_TXN_TYPE` | `APPROVAL` 또는 `CANCEL` |
| `PCD_PAY_OID` | 주문번호 |
| `PCD_PAY_TIME` | `YYYY-MM-DD HH:mm:ss` 승인 시각 |
| `PCD_PAY_CANCEL_TIME` | 취소 시각. 승인은 null |
| `PCD_SETTLE_DATE` | 정산일 |
| `PCD_PAY_TYPE` | 예: `card`, `easypay` |
| `PCD_PAYER_NAME` | 결제자명 |
| `PCD_PAY_GOODS` | 상품명 |
| `PCD_PAY_AMOUNT` | 결제 금액. 취소 건도 취소 금액 기준 양수 |
| `PCD_FEE_SUPPLY` / `PCD_FEE_VAT` / `PCD_FEE_TOTAL` | 수수료. 취소는 음수일 수 있다. 부호를 뒤집지 않는다 |
| `PCD_SETTLE_AMOUNT` | 정산 반영액. 승인 예시 37756, 취소 예시 -49450. 부호를 유지한 채 합산 |

`PCD_PAGE_TOTALS`는 건수, 승인액, 취소액, 수수료, 정산액이다. 수수료 절삭 때문에 건별 합과 ±N 원 차이가 날 수 있다. 합계가 필요하면 마지막 페이지까지 더한 값을 쓴다.

정렬은 정산일 필터 안에서 승인 시각 최신순이다. 같은 시각이면 승인이 취소보다 먼저고, 한 주문의 여러 취소는 취소 시각이 오래된 순이다.

제한은 초당 1회, 2분당 20회를 넘기면 거절이다. 정산일이 당일이면 당일 07:00부터 조회된다. 그 전이거나 미래 정산일이면 `PSTL0001`이다. 코드 전체 목록은 응답 코드 페이지의 PSTL 절이다.

### 4.2 정산지급대행(Hub) 이체가능 잔액 — 지급 재원

Hub는 결제 정산과 다른 상품이다. 가맹점이 하위 셀러에게 이체할 돈의 잔액이다. 문서의 정의는 「이체 가능한 잔액」이고, 응답은 다음 네 값이다.

| 필드 | 의미 |
|---|---|
| `total_account_amt` | Hub 사용 시작 이후 누적 정산금액 |
| `total_transfer_amt` | 누적 이체완료 금액 |
| `remain_amt` | 이체 가능한 잔액 |
| `api_tran_dtm` | 요청 시각, 밀리초 |

예시 관계는 누적 정산 1,000,000 − 누적 이체 200,000 = 잔액 800,000이다. 선불로 고객이 충전해 둔 예치와 문서가 같다고 말하지 않는다. 정산금이 Hub 재원으로 쌓이고, 그 안에서 이체한 만큼 빠지는 구조로 설명돼 있다. 사용자가 말한 예치금은 이 `remain_amt`다. 출금 절차는 4.3이다.

| 단계 | 테스트 | 운영 |
|---|---|---|
| 토큰 | `POST https://demohub.payple.kr/oauth/token` | `POST https://hub.payple.kr/oauth/token` |
| 잔액 | `POST https://demohub.payple.kr/account/remain` | `POST https://hub.payple.kr/account/remain` |

토큰 요청 본문은 `cst_id`, `custKey`, `code`(영문+숫자 10자리, 상점이 매번 생성)다. 응답은 `result`(예: `T0000`), `access_token`, `token_type: Bearer`, `expires_in: 60`이다. 토큰은 60초다. 정산 조회의 30분과 다르다.

잔액 요청 헤더는 `Authorization: Bearer {access_token}`다. 본문은 `cst_id`, `custKey`다. `custKey`는 서버에서만 둔다. 이 엔드포인트의 호출 횟수 제한은 조사한 페이지에 없다. **확인 필요**다. 건별 이체 결과 조회는 매일 23:00부터 다음 날 01:00 전에 막힌다고 적혀 있다. 잔액 조회에 같은 차단이 있는지는 **확인 필요**다.

Hub로 보낸 이체의 상대 통장 표시(`print_content`)는 최대 6자다. 국민은행 칸과의 대응은 4.3이다.

### 4.3 예치금 조회, 출금, 이력

기준은 2026-11-30의 v2 원문이다. 화면 주소는 `https://docs.payple.kr/v2/hub-payout`, 원문은 `https://docs.payple.kr/v2/md/hub-payout.md`다. 자주 묻는 질문은 `https://docs.payple.kr/v2/md/ref/faq.md`, 이체 웹훅은 `https://docs.payple.kr/v2/md/ref/webhook.md`다. 7장의 4번은 이 답을 받기 전 문장이다. 예치금 경로는 이 절이 우선이다.

**잔액이 어느 API인가.** v2는 정산지급대행을 「페이플이 파트너에게 정산할 금액을, 플랫폼이 지정한 계좌로 지급하는 서비스」라고 적는다. 자주 묻는 질문은 그 돈이 정산예정일 오전 5시에서 7시 사이에 정산지급대행 전용계좌로 들어간다고 한다. 그 다음 통장으로 나오는 단계는 파트너가 이체를 요청할 때다. 파트너 관리자에서도 API 없이 이체할 수 있다. 그래서 통장에 자동으로 찍히지 않고 페이플에 쌓이는 잔액은 `remain_amt`다. 4.1의 `PCD_SETTLE_AMOUNT`를 더해도 이 잔액이 되지 않는다. 정산내역은 건 목록이고 출금 API가 없다.

v2 문서의 수취 쪽 이름은 셀러 계좌다. 심다 국민은행 법인 계좌가 그 수취 계좌로 등록돼 있는지는 문서에 없다. **확인 필요**다. 등록 전에는 잔액 조회만 되고, 꺼내기는 그 계좌의 `billing_tran_id`가 있어야 한다.

잔액 조회는 읽기만 한다. 매 요청마다 토큰을 새로 받는다. 토큰은 60초다.

| 단계 | 테스트 | 운영 |
|---|---|---|
| 토큰 | `POST https://demohub.payple.kr/oauth/token` | `POST https://hub.payple.kr/oauth/token` |
| 잔액 | `POST https://demohub.payple.kr/account/remain` | `POST https://hub.payple.kr/account/remain` |

토큰 본문은 `cst_id`, `custKey`, `code`(영문+숫자 10자리, 상점이 매번 생성)다. 응답은 `result` `T0000`, `access_token`, `token_type` `Bearer`, `expires_in` `60`이다. 잔액 헤더는 `Authorization: Bearer {access_token}`, `Content-Type: application/json`, `Cache-Control: no-cache`다. 본문은 `cst_id`, `custKey`다. 성공 응답은 `result` `A0000`과 `total_account_amt`(누적 정산), `total_transfer_amt`(누적 이체완료), `remain_amt`(이체 가능 잔액), `api_tran_dtm`(밀리초)다. 정산지급대행은 등록된 IP만 허용한다. 잔액 조회의 호출 횟수 제한은 v2 잔액 절에 없다. **확인 필요**다. 테스트와 운영의 `cst_id`, `custKey`는 서로 다르다.

**꺼내기.** 출금 버튼 하나에 해당하는 단일 API는 없다. 계좌를 한 번 확인한 뒤, 대기와 실행을 나눈다. 헤더와 토큰은 잔액 조회와 같다. 호스트도 같다.

| 단계 | 경로 | 돈이 움직이는지 |
|---|---|---|
| 계좌 확인 | `POST /inquiry/real_name` | 아니오. `billing_tran_id`를 받는다. 테스트는 실제 계좌를 검증하지 않고 고정된 유효 응답을 준다. |
| 이체 대기 | `POST /transfer/request` | 은행 이체는 없다. 다만 대기 금액만큼 `remain_amt`가 줄어든다. 취소(`/transfer/execute`의 `execute_type` `CANCEL`)해야 잔액이 돌아온다. |
| 이체 실행 | `POST /transfer/execute` | `execute_type` `NOW`는 접수다. `result` `A0000`은 완료가 아니다. 완료는 웹훅 또는 실행결과 조회다. |

대기 본문의 금액은 `tran_amt`(문자열)다. 테스트는 `1000`만 허용한다. `print_content`는 상대 계좌 거래내역에 찍히는 문구로 최대 6자다. 비우면 파트너 상호명이다. `distinct_key`를 비우면 페이플이 발급한다. 같은 날의 대기는 실행 전까지 같은 `group_key`로 묶이고, 날짜가 바뀌어도 대기 건은 자동 취소되지 않는다. 실행은 `group_key`와 `billing_tran_id`(`ALL`이면 그 그룹의 대기 전부)를 보낸다. 매일 23:00부터 다음 날 01:00 전에는 실행과 대기 취소가 거부된다. 건별 결과 조회도 그 시간에 막힌다. 실행 처리량은 초당 약 2건이라는 자주 묻는 질문이 있다. 이것은 잔액 조회의 한도가 아니다.

국민은행에서 이 입금을 알아보는 값으로 문서가 적어 둔 것은 `print_content`뿐이다. 웹훅 필드 설명은 「입금계좌인자내역」이고 예시는 `정산테스트`다. 웹훅의 `account_holder_name`은 돈을 받는 계좌의 예금주지, 국민은행 입금자(보낸 분)가 아니다. 보낸 분 칸에 「페이플」이 찍히는지, `print_content`가 적요·받는 분·보낸 분 중 어디에 가는지는 문서에 없다. **확인 필요**다. 법인 통장 샘플 한 건으로 6자 문구와 칸을 맞춰야 한다.

**이력.** 적립과 출금을 한 원장으로 내려 주는 API는 v2 목차에 없다. 잔액 API는 조회 시점의 누적값이다. 출금이 끝난 건은 실행결과로 본다.

| 조회 | 경로 | 범위 |
|---|---|---|
| 건별 | `POST /transfer/result` | 성공과 실패. 23:00–01:00에는 막힌다. 실행 직후는 아직 없을 수 있다. |
| 일별 | `POST /transfer/result/date` | 성공한 이체만. 시간 제한 없음. |
| 그룹 | `POST /transfer/result/group_key` | 성공한 이체만. |
| 대기 | `POST /request/result/group_key` | 아직 실행하지 않은 대기. |

적립 시각으로 문서에 있는 것은 정산예정일 오전 5시–7시의 전용계좌 입금뿐이다. 그 입금의 건별 원장은 없다. 4.1 정산 행의 합이 `total_account_amt` 증가와 같은지는 **확인 필요**다. 대기만 넣어도 `remain_amt`가 줄어들므로, 잔액이 줄었다고 국민은행 입금이 일어난 것은 아니다. 같은 이체 웹훅이 처리 중과 최종으로 두 번 올 수 있다. 같은 건은 `distinct_key`로 한 번만 반영한다.

**출금 요청을 ERP가 자동으로 보내면 안 되는 이유.** `transfer/execute`는 페이플 잔액을 국민은행 계좌로 보내는 외부 지급이다. 되돌리기는 이 조회 API에 없다. 대기 API도 읽기가 아니다. 대기가 잔액을 먼저 잠그고, 실행 응답의 성공 코드는 접수일 뿐이다. 접수를 완료로 보고 다시 보내면 같은 금액을 두 번 접수할 수 있다. 대기는 다음 날로 넘어가도 남아, `ALL` 실행이 어제 건까지 내보낸다. 파트너 관리자에서 사람이 이미 이체할 수 있어, ERP가 같은 잔액을 동시에 보낼 수 있다. 테스트 금액 고정과 23:00–01:00 거부는 운영의 이중 송금을 막지 못한다.

그래서 잔액 조회만 자동으로 한다. 대기 초안과 실행은 사람이 금액, 수취 계좌, `print_content`를 확인한 뒤에 각각 승인한다. 승인 없이 스케줄이 `NOW`를 호출하지 않는다. 승인된 한 건은 `distinct_key`를 ERP가 만들어 한 번만 보낸다.

## 5. 슬랙에서 파일 받기

지금 봇은 파일을 받지 않는다. `classifyEvent`는 `subtype`이 있거나 `text`가 비어 있으면 무시한다. `file_share`는 subtype이라 테스트에서도 무시 케이스다. 매니페스트 봇 스코프에 `files:read`가 없고, 이벤트는 `app_mention`, `message.channels`, `message.groups`, `message.im`뿐이다. 소켓 모드가 켜져 있다.

파일이 채널에 올라가면 메시지 이벤트 안에 `files` 배열이 실린다. 예전의 단일 `file` 노드가 아니다. 공식 예시의 메시지 필드는 `type: message`, `subtype`에 해당하는 파일 공유, `text`, `files[]`, `user`, `upload`, `ts`, `channel`, `channel_type`이다. `upload`가 true면 올린 시점의 공유다. `user`는 공유한 사람이며 처음 올린 사람과 다를 수 있다.

`files[]`에서 저장에 쓸 필드는 `id`, `name`, `title`, `mimetype`, `filetype`, `size`, `mode`, `is_external`, `url_private`, `url_private_download`다. 미리보기 URL은 숫자 추출에 쓰지 않는다.

다운로드는 `url_private` 또는 `url_private_download`에 `GET`하고 `Authorization: Bearer {봇 토큰}`을 붙인다. 스코프는 `files:read`다. 봇이 그 채널에 있어야 한다. 토큰을 붙이기 전에 다음을 본다.

- `mode`가 `external`이거나 `is_external`이 true이거나 `filetype`이 `remote`면 슬랙 밖 URL이다. 봇 토큰을 보내지 않는다.
- 호스트가 `files.slack.com`과 정확히 같을 때만 토큰을 붙인다. 문자열 접두 검사로 넘기지 않는다.
- 리다이렉트마다 호스트를 다시 검사하고, 슬랙 호스트가 아니면 `Authorization`을 뺀다.

슬랙 커넥트에서 막 올라온 파일은 `file_access: check_file_info`만 있고 URL이 없다. `files.info`로 다시 읽는다. 악성코드 검사가 끝나기 전에는 다운로드가 실패할 수 있다. 크기 제한에 걸린 실패와 구분해 잠시 뒤 한 번 더 본다. 재시도 횟수는 설계에서 정한다.

크기 한도는 슬랙 도움말 기준 파일당 1GB, 데스크톱에서 메시지당 끌어다 놓기 10개다. 무료 워크스페이스의 저장 용량 한도는 도움말 본문에 1GB와 별도로 적혀 있고, 앱이 받는 실패 코드는 팀 정책에 따라 `file_upload_size_restricted`가 될 수 있다. 통장 파일은 그보다 훨씬 작게 거절 상한을 두는 것이 맞다. 상한 숫자는 설계 결정이다.

이미지와 엑셀은 `mimetype`과 `filetype`으로 가른다. 확장자만 믿지 않는다.

| 갈래 | 신호 | 처리 |
|---|---|---|
| 이미지 | `image/jpeg`, `image/png`, `image/gif`, `image/webp` | 2장의 비전 초안. GIF는 첫 프레임 |
| 표 계산 | `xlsx`는 `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`, `xls`는 `application/vnd.ms-excel`, csv는 `text/csv` 또는 `text/plain` + 확장자 | 3장의 파서. `xls`가 HTML인 경우는 매직 바이트로 다시 가른다 |
| 그 외 | PDF, zip, HEIC | 저장만 하고 행 추출은 하지 않는다. 사람에게 엑셀 또는 PNG를 다시 요청 |

소켓 모드에서도 페이로드는 이벤트 API와 같다. 파일을 받으려면 `classifyEvent`가 `files`가 있는 메시지를 subtype 때문에 버리지 않아야 하고, 매니페스트에 `files:read`가 있어야 한다. `file_shared` 이벤트를 추가로 구독할지는 설계 선택이다. 메시지에 `files`가 이미 있으면 필수까지는 아니다. 소켓 모드 연결 자체는 파일 바이트를 실어 주지 않는다. 바이트는 웹 API로 `url_private`를 받아야 한다.

## 6. 입금과 청구를 짝 짓는 규칙

Odoo 은행 대사와 이카운트 입금보고서에서 가져올 규칙은 다섯 가지다. 자동 확정은 하지 않고, 제안과 사람 승인으로 나눈다. 금액 단위는 원 정수다.

1. 입금자명 변형은 별칭으로만 맞춘다. 받는 통장에 찍히는 이름은 보낸 사람이 고칠 수 있고, 개인 KB 기준으로 10자다. `(주)`, `주식회사`, `㈜`, 공백을 뺀 뒤 거래처의 통장 표기 별칭과 비교한다. 적요에 청구번호가 있으면 이름보다 우선한다. Odoo는 라벨이 거래처명·과거 대사에 쓰인 이름과 맞으면 거래처를 제안하고, 계좌번호가 있으면 그것으로 거래처를 정한다. KB 엑셀에 상대 계좌가 있는지는 **확인 필요**다. 이름만 같은 제안은 승인 전이다.
2. 부분 입금은 잔액을 남긴다. 한 청구의 미수보다 작은 입금은 그 청구에 연결하되 완납으로 닫지 않는다. Odoo는 부분 금액만 맞추고 잔액을 열어 둔다. 이카운트 입금보고서는 들어온 금액만 외상매출금 대변에 넣는다. 오래된 미수부터 제안한다.
3. 합산 입금은 같은 거래처의 열린 청구 합과 입금액이 같을 때만 제안한다. Odoo는 거래처가 정해진 뒤 입금액이 열린 청구의 합과 같으면 그 전부를 후보로 본다. 합이 같고 후보가 한 묶음일 때만 자동 제안에 올리고, 묶음이 여러 개면 사람이 고른다. 10억 원 단위로 쪼개진 입금은 같은 날·같은 이름의 연속 입금을 한 묶음으로 볼 수 있는지 **확인 필요**다. 심다 규모에서는 예외로 둔다.
4. 수수료를 뺀 입금은 차액을 수수료로 분리한다. 이카운트는 입금보고서에 실제 입금액과 수수료를 나눠 적어, 외상매출금은 둘의 합으로 줄인다. Odoo는 라벨에 수수료가 있거나 잔액이 작으면 수수료 계정으로 상각하는 모델을 둔다. 기본 허용 차액은 Odoo 문서의 3%를 그대로 쓰지 않는다. 심다는 원 단위 상한(예: 이체 수수료 500원·1,000원)만 자동 제안하고, 그 이상은 사람이 본다. 상한 숫자는 설계 결정이다. 카드 수수료가 이미 빠진 페이플 정산 입금은 고객 청구와 직접 맞추지 않고, 4.1의 `PCD_SETTLE_AMOUNT` 합과 맞춘다.
5. 한 금액이 청구 하나와 정확히 같고 거래처도 맞으며, 같은 금액의 다른 열린 청구가 없으면 제안 강도를 높인다. 그래도 첫 버전은 버튼 승인 뒤에 반영한다. Odoo의 자동 대사는 같은 조건에서도 모델이 켜져 있어야 한다. 심다는 그 스위치를 나중에 연다. 같은 시각·같은 금액·같은 잔액·같은 적요는 한 건으로 본다. 파일을 두 번 올려도 미수를 두 번 줄이지 않는다.

페이플 결제자명(`PCD_PAYER_NAME`)과 KB에 찍히는 정산 입금자명은 다를 수 있다. 고객 계좌이체(청구서 계좌)와 PG 정산 입금을 한 규칙에 넣지 않는다.

## 7. 설계에 바로 반영할 것

1. KB 법인 엑셀의 칸·인코딩·머리글은 샘플 파일 전까지 확정하지 않는다. 개인 도움말의 받는 분 표시 10자, 내 통장 7자만 별칭 정규화에 쓴다.
2. 캡처는 `claude-opus-5-5` 비전 초안이고, 잔액 연쇄가 맞으며 사람이 승인한 행만 저장한다. 미리보기 이미지는 쓰지 않는다.
3. 엑셀 라이브러리가 없다. xlsx는 exceljs, 구형 xls는 시트JS 0.20.3 CDN tarball이다. npm의 `xlsx` 0.18.5는 쓰지 않는다.
4. 페이플 「예치금」은 정산내역의 지급 예정액과 Hub `remain_amt` 중 무엇인지 정한 뒤에 조회 경로를 고른다. 둘의 인증 호스트와 토큰 수명이 다르다.
5. 파일 수신은 `files:read`와 `classifyEvent`의 subtype 예외가 선행이다. 이미지와 스프레드시트는 mimetype으로 가른다.

## 8. 출처

확인한 날짜는 2026-11-30이다.

국민은행

- 기업뱅킹 이용가이드 (조회·거래내역조회 존재, 파일 형식 없음): https://obiz.kbstar.com/quics?page=C065542&cc=b066450:b066454
- 기업 입출금 자동통지 항목·SMS 예시: https://obiz.kbstar.com/quics?page=C025020
- 기업뱅킹 설치프로그램 (X-Grid): https://obiz.kbstar.com/quics?page=C023907
- 개인 이체 도움말 (내 통장 7자, 받는 분 통장 10자): https://obank.kbstar.com/quics?helppage=C055027&page=C019698
- 다건이체 업로드 엑셀 (거래내역 내려받기와 무관): http://img2.kbstar.com/obj/obiz/multiple_transfer_guide.pdf
- 개인 거래내역 저장이 엑셀이라는 2023-10-22 이용 후기. 칸 구성은 이 글에 없다: https://magazine-k.tistory.com/2318

Claude 비전

- Vision (형식, 크기, 장수, 축소, 한계): https://platform.claude.com/docs/en/build-with-claude/vision
- 이 저장소 기본 모델: `server/slack/model.ts`, SDK 1.6.0: `package-lock.json`

엑셀

- SheetJS 설치 안내 (CDN이 배포 위치): https://docs.sheetjs.com/docs/getting-started/installation/standalone
- CVE-2023-30533 논의와 npm 0.18.5 / CDN 0.19.3 이후: https://github.com/SheetJS/sheetjs/issues/2822
- npm `xlsx` 최신 공개 버전 문제 정리: https://safeguard.sh/resources/blog/npm-xlsx

페이플

- 국내 정산내역 조회: https://docs.payple.kr/operation/reconciliation/settlement-transactions
- 정산 파라미터: https://docs.payple.kr/parameters/reconciliation/settlement
- Hub 이체가능 잔액: https://docs.payple.kr/operation/hub/remaining-balance
- Hub 운영 파라미터 (잔액 응답 필드): https://docs.payple.kr/parameters/hub/operation
- 응답 코드: https://docs.payple.kr/response-code
- 문서 트리가 2026-10-02 이후 갱신되지 않는다는 배너와 `/v2` 안내: 위 페이지 공통. v2 본문은 미대조.

슬랙

- 파일 작업, `files:read`, `url_private` 다운로드, 원격 파일 주의: https://docs.slack.dev/messaging/working-with-files
- `file_share` 메시지 (이제 `files` 배열, 이벤트 페이지는 더 이상 서빙되지 않는다고도 적음): https://docs.slack.dev/reference/events/message/file_share
- `files:read` 스코프: https://docs.slack.dev/reference/scopes/files.read
- 업로드 한도 1GB, 한 메시지 10개: https://slack.com/help/articles/201330736-Add-files-to-Slack
- 이 저장소의 무시 조건과 매니페스트: `server/slack/bot.ts`, `docs/erp/slack-app-manifest.yml`

대사

- Odoo 은행 대사 (정확 일치, 3% 허용, 통화, 라벨 속 금액, 부분 입금과 완납 표시): https://www.odoo.com/documentation/master/applications/finance/accounting/bank/reconciliation.html
- Odoo 대사 모델·파트너 매핑: https://www.odoo.com/documentation/20.0/applications/finance/accounting/bank/reconciliation_models.html
- Odoo 19 거래처·금액 매칭 순서 (포럼의 공식 답변 정리): https://www.odoo.com/forum/help-1/bank-transaction-auto-reconciliation-in-odoo-190-odoo-184-odoo-183-278530
- 이카운트 수수료 차감 후 입금 (입금보고서의 실입금액·수수료): https://www.ecount.com/kr/ecount/service/faq-view?record_sid=7WCOL4N5A2P1GK6
- 이카운트 카드매출 수금 (통장입금액과 수수료를 나눠 총액): https://www.ecount.com/kr/ecount/service/faq-view?record_sid=7WCS3QT91SO1GPC
