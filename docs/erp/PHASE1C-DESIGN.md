# ERP 1C 설계 — 입금·은행 내역 · 미수금 · 페이플 예치금

작성 2026-11-30. **설계서 3판 · 검토용.** 국민은행에서 받은 거래를 직원이 확인하면 ERP가 입금과 청구를 연결한다. 대표는 폰과 슬랙에서 같은 기준으로 미수를 확인한다. 페이플 예치금은 장터의 별도 잔액으로 표시한다. [로드맵 5장](ROADMAP.md) · [계획서 4-1·8장](PLAN-v2.md) · [1B 청구·결재](PHASE1B-DESIGN.md) · [슬랙 봇](SLACK-BOT.md) · [1A DB 반영 규칙](PHASE1A-DESIGN.md) · [1C 조사](PHASE1C-RESEARCH.md)

## 0. 사용 흐름

| 누가 | 어디에서 | 결과 |
|---|---|---|
| 대표·직원 | 비공개 슬랙 입금 채널에 국민은행 파일·캡처 공유, 또는 ERP 입금 앱에 파일·텍스트 입력 | 기간·건수·입출금 합계와 각 행을 대조한다. **사람이 ‘확인하고 가져오기’를 눌렀을 때** 거래 원장에 반영한다. |
| ERP·대표·직원 | 입금 앱 › 짝 맞추기 | 직원은 후보를 대조해 부분·합산 입금을 배분한다. 청구번호 또는 확인된 상대 계좌 증거까지 있는 강한 일치만 자동 확정한다. ‘청구 아님’은 대표가 확정한다. |
| 세금계산서 담당자 | 슬랙에서 “오늘 입금된 금액 중에 36000원짜리 세금계산서 발행해줘” | 오늘의 확인된 입금에서 거래처를 제안한다. 직원이 두 품목과 입금을 확인하면 초안·입금 연결·대표 승인 요청을 함께 저장한다. |
| 대표·직원 | ERP 오늘 › 미수 또는 연결된 직원 DM | “이번 달 미수 얼마?”에 공급월·조회 기준일·미수 합계·확인 필요 건수와 거래처별 내역으로 답한다. |
| 대표 | ERP 오늘 › 페이플 예치금, 대표 DM | 99 서버가 조회한 잔액과 확인 시각을 본다. 꺼내기는 ERP 승인 후 대표가 관리자에서 직접 실행하고 결과를 기록하는 안을 기본으로 둔다. |

11-30 사용자가 비공개 ‘입금’ 채널, 금융정보 열람 범위와 보존, 짝 맞춤·미수 집계 기준 및 페이플 예치금의 뜻과 조회 주기를 확정했다. 노션 운영 확인 결과는 1장, 결정을 기다리는 출금 실행 방식은 10장에 있다.

## 1. 데이터 (수파베이스 simda, Drizzle)

| 표 | 주요 칸 | 한 행의 의미 |
|---|---|---|
| `erp_bank_imports` 가져오기 묶음 | 계좌 별칭, 출처·입력 종류, 안전한 자료명·Slack file ID, 원본 SHA-256, 추출기 버전, 제출자·시각, 확인자·시각, 기간, 읽은 행·신규·중복·제외 건수, 신규 입금·출금 합계 | 확인을 마친 파일·캡처·붙여넣기 한 건. 재업로드 시 기존 묶음과 결과를 찾아갈 수 있다. 본문·이미지는 저장하지 않는다. |
| `erp_bank_transactions` 은행 거래 | 첫 묶음 ID·원본 행 순번, 계좌 **별칭**, 거래일·시각과 정밀도, 방향, 원 단위 양의 금액, 거래 후 잔액(음수 가능·누락 NULL), 가린 입금자/상대방 표기·적요, 거래 식별 키, 청구 아님 표시, 버전·정정 이력 | 입금·출금 한 줄. 현금 입금액·미배분액·청구 연결은 입금 방향만 사용한다. 은행 사실과 나중에 적용한 업무 분류를 분리한다. |
| `erp_bill_bank_matches` 청구–입금 짝 | 거래 FK, 청구 FK, 실제 배분액, 사람이 확인한 수수료 조정액, 발생 경로, 증거·규칙 버전, 확정/해제 주체·시각·사유 | 한 입금을 여러 청구에 배분하거나 한 청구에 여러 입금을 적용한다. 실제 수납과 수수료를 따로 집계하고 해제 시 둘 다 되돌린다. |
| `erp_payple_snapshots` 예치금 스냅숏 | 가맹점 별칭·환경, 조회 키, 조회 시각, 공급자 기준 시각(있을 때), 성공/실패, 가용 잔액·통화, 정제된 오류 분류, 알림 상태 | 조회 한 번의 결과. 실패하면 금액은 NULL이다. 마지막 성공 금액을 새 성공값으로 복사하지 않는다. |
| `erp_bank_payer_aliases` 확인된 고정 입금자 | 거래처 FK·은행 자료가 식별하는 상대 계좌 별칭·확인 직원·시각 | 은행 자료가 실제 상대 계좌를 구별해 주는 비식별 고정 별칭을 원본과 대조해 한 거래처에만 연결한다. 비슷한 상호명을 직원이 임의로 입력해서 이 값을 만들 수 없다. 통장 표시 이름 목록 `payer_names`와 구분한다. 계좌번호·그 해시를 보관하지 않는다. |
| `erp_payple_withdrawals` 수동 꺼내기 기록 | 가맹점·환경·원화 금액·수취 계좌 별칭·통장 표시 6자, 대표가 기록한 관리자 완료 참조·실지급액·일자, 국민은행 거래 FK | 1B 결재 원장과 대표의 관리자 실행 결과, 통장 대조를 연결한다. |

보조 표 `erp_bank_operations`에 변경 요청 키·직원·동작·내용 지문·결과 ID를 남겨 재전송에 같은 결과를 돌려준다. 기존 `erp_bills`에는 과거 청구의 수납 대조 시각 `payment_history_checked_at`, 수납 변경 버전 `payment_version`을 더한다. 배분·해제·수수료·과거 대조는 수납 버전을 올리고 1B의 결재 대상 `content_version`을 보존한다. 입금액·미수액·입금 상태는 조회 때 계산한다. 활동은 `erp_activity`를 쓴다. [현재 표 정의](../../shared/erp-schema.ts) · [청구 읽기](../../server/erp/bill-reads.ts) · [활동 저장소](../../server/erp/store.ts)

### 국민은행 행의 식별과 중복

1. 계좌 별칭은 서버의 고정 목록(시작은 국민은행 ‘주거래’)에서 고른다. 실제 계좌 하나에 별칭 하나를 고정한다. 같은 계좌를 쓰는 simgo.kr와 simda.me는 같은 별칭이다. ‘기타’는 특정 계좌에 지정한 경우만 열고 계좌가 추가되면 고유 별칭을 등록한다. 계좌번호나 그 해시를 키로 쓰지 않는다. 자료명에 이름·긴 숫자가 들어가면 `국민은행 거래내역.xlsx` 같은 표준 이름으로 대체한다.
2. 은행 거래일과 실제 표기된 시각을 한국 시각으로 해석하고 시·분/초 정밀도를 보존한다. 날짜만 있으면 시각 NULL이다. 거래 금액 한쪽만 유효해야 한다. 원·쉼표·부호를 검증해 방향과 양의 금액을 분리하고 표의 소계·이월 잔액·총계를 거래 행에서 제외한다. KB기업뱅킹 공개 가이드는 거래내역조회 기능까지 설명한다. 파일 종류(XLSX·구형 XLS·HTML형 XLS·CSV 등), 인코딩(UTF-8/CP949), 머리글·실제 열 이름·출금 부호는 **확인 필요**다. 샘플은 지금 별도로 받지 않는다. 새 비공개 채널에 올라오는 **첫 실제 국민은행 법인 파일 1개**의 구조로 칸을 확정한다. 그 전에는 머리글 이름으로만 칸을 찾는다. 앞쪽 행에서 공백·줄바꿈을 정리한 제목과 날짜/입금/출금/잔액 등 이름 후보를 찾고, 열 순번에 의존하지 않는다. 미인식·중복 제목·필수 칸 누락은 저장을 막고 미리보기에서 직원이 원본 머리글과 ERP 칸을 직접 대응시킨 뒤 검산·재확인한다. 바이너리 형식 자체를 읽을 수 없으면 저장 없이 CSV로 다시 받는다. 첫 파일 이후 대응표 고정 절차는 7장에 있다. [국민은행 형식 조사 1·3장](PHASE1C-RESEARCH.md)
3. 같은 별칭·동일 파일 바이트(붙여넣기는 전달받은 텍스트)의 SHA-256이면 이미 확인한 묶음을 반환한다. 기간이 겹치는 다른 파일은 행 단위로 확인한다. 신뢰할 은행 고유 거래 ID가 샘플에서 확인되면 별칭과 함께 지문으로 사용한다. 기본 강한 키는 `별칭 | 거래일 | 시각·정밀도 | 방향 | 금액 | 거래 후 잔액`을 표준화한 SHA-256이다. 행 번호·파일명·OCR 표기 이름은 교차 파일 키에 넣지 않는다.
4. 별칭·날짜·방향·금액을 먼저 찾아 **같은 네 값이 있으면 잔액이나 시각이 달라도 신규로 저장하지 않는다.** 강한 키와 핵심 값까지 양쪽 유일하게 같으면 중복, 다른 값이 하나라도 있거나 기존 약한 키·반복 행·자료 누락이 있으면 ‘충돌’이다. 캡처의 잔액 한 자리가 틀려도 같은 검사를 거친다. 사람이 두 원자료를 확인해 기존 거래인지 별개 거래인지 결정한다. 별개로 인정한 근거와 구별 순번을 남긴다.
5. **동일 계좌·기간에 엑셀 자료가 있으면 캡처 행은 저장하지 않는다.** 엑셀의 조회 범위와 날짜가 일부 겹치면 겹친 구간만 제외하고 나머지는 별도 미리보기한다. 엑셀이 늦게 들어왔으면 기존 캡처 행·짝을 유지한 채 행별 대조해 동일 건은 재사용하고 불일치는 대표 정정으로 보낸다. 같은 파일·동시 업로드는 별칭 단위 잠금 안에서 엑셀 유무와 4번 충돌을 다시 검사한다. 신규 건수·합계가 바뀌면 409와 새 미리보기를 반환한다. 원장 정정 시 기존 배분을 해제하고 최초 묶음과 무효 행을 보존한다.

### 노션 입금 내역 이관 (있으면)

**이관 생략.** 2026-11-30 Claude가 운영 노션에서 확인한 ‘입금 내역’ 표는 **0건**이다. 칸은 입금자명(title), 입금일(date), 금액(number), 거래 키·적요(rich_text), 계좌(select, 주거래/기타), 짝 맞춤(select, 자동 연결/수동 연결/확인 필요/청구 아님), 거래처·청구(relation)다. 칸 구성과 상태 이름만 ERP 설계의 참고로 사용한다. 이관 스크립트·가상 입금·기초 배분은 만들지 않는다. 과거 청구의 실제 수납 여부는 2-3의 대조 절차를 따른다.

## 2. 짝 맞추기와 미수금

### 2-1. 짝 맞춤 네 상태

아래 이름은 운영 노션의 선택지와 같다. 후보 제안은 **확인 필요**에서 보여 준다. 제안을 읽거나 초안 미리보기를 열어도 배분액은 바뀌지 않는다.

| 입금 목록 표시 | 조건 | 집계·사람의 행동 |
|---|---|---|
| **자동 연결** | 아래의 기본 조건에 더해 **정확한 청구번호 또는 확인된 고정 상대 계좌 별칭**이 있다. | 증거 종류·규칙 버전을 남기고 실제 배분을 저장한다. |
| **수동 연결** | 직원이 기존 청구·배분액, 또는 ‘입금으로 청구 등록’ 미리보기의 거래처·금액을 확인했다. | 확정한 배분만 집계한다. 사람이 정한 배분이 포함되고 전액 배분됐으면 수동 연결로 표시한다. |
| **확인 필요** | 미배분액이 있거나, 동명이인·동액 후보·부분/합산·기간 차이·청구 없음·원자료 충돌이 있다. | 가능한 청구와 근거(입금자 일치, 금액 차이, 날짜 차이)를 제안한다. 일부 확정한 건은 ‘부분 연결 20,000원 · 남음 16,000원’처럼 표시한다. 확정분만 집계한다. |
| **청구 아님** | 내부 이동·PG 정산·차입·페이플 꺼내기에 대해 **대표가 해당 입금과 사유를 확인**했다. 직원·자동 규칙은 후보만 만든다. | 확정 전까지 ‘확인 필요’다. 활성 짝이 있으면 먼저 해제하며, 대표가 분류를 되돌릴 수 있다. 출금은 은행 원장에 보관한다. |

- **자동 확정 요건.** 첫 자료를 사람이 대조해 규칙을 켠 뒤, 거래처의 등록 입금자명과 정확히 일치하고, 작성일부터 30일 이내인 발행 완료 청구 한 건과 입금 전액이 같으며, 양쪽에 배분 이력·경쟁 후보가 없어야 한다. **이 조건만 맞으면 제안**이다. 추가로 ① 적요에 해당 청구의 전체 고유 청구번호가 경계까지 정확히 일치하거나 ② 은행이 식별한 상대 계좌가 그 거래처에 확인 등록된 고정 별칭과 일치해야 자동 확정한다. 은행 파일에서 안정적인 상대 계좌 별칭을 검증할 수 없으면 ②를 비활성화한다. 입금자명 문자열·직원 추측·캡처 OCR만으로 계좌를 식별하지 않는다.
- **제외 우선순위.** 입금자 또는 적요가 ‘페이플’이나 등록된 페이플/파트너 상호 문구를 포함하면 청구번호가 보여도 고객 자동 연결을 차단하고 ‘확인 필요’로 보낸다(5-3). 대표 개인 명의, 받는 분 10자 잘림, `(주)` 제거·유사 이름도 자동 연결 금지다. 직원이 원자료를 보고 거래처의 입금자명 별칭으로 등록해 수동 후보를 개선할 수 있다. 별칭 등록만으로 이 예외가 자동 확정 대상이 되지 않는다. 충돌·해제·정정 이력이 있는 건은 수동 확인한다.

- **금액과 날짜**. 부가세 포함 청구 합계는 DB `invoice_total_amount`(코드 `erpBills.totalAmount`)다. 단일 품목 이관·다중 품목 모두 1B의 `checkedAmounts` 기준을 쓴다. 후보는 입금일과 작성일 차이를 보여 주고, 선입금이나 작성일로부터 30일을 넘긴 후보도 직원이 찾아볼 수 있다. 이름만 유사하거나 금액만 같으면 자동으로 거래처를 지정하지 않는다. 고객 별칭 추가는 거래처 편집으로 따로 확인받는다. [금액 계산](../../shared/erp-billing.ts) · [청구 읽기](../../server/erp/bill-reads.ts)
- **부분·여러 달 합산.** 같은 거래처의 열린 청구를 오래된 공급월부터 배열하고, 미수를 합쳐 입금액이 되는 묶음이 하나일 때만 제안한다. 같은 달 동순위나 다른 조합으로도 같은 금액이 나오면 확인 필요다. 직원이 청구별로 금액을 확인한 뒤 확정한다.
- **배분 예시**. 100,000원 청구에 40,000원·60,000원이 들어오면 짝 두 개를 확정해 미수가 60,000원 → 0원이 된다. 100,000원 입금 한 건을 60,000원·30,000원 청구에 배분하면 10,000원은 미배분으로 남는다. 한 거래처의 여러 청구를 기본 후보로 제시하고 다른 거래처 건까지 합쳐 보낸 경우는 owner가 근거를 확인해 수동 연결한다.
- **수수료 차감.** 예를 들어 50,000원 청구에 49,500원이 들어오면 차액 500원을 ‘수수료 후보’로 표시한다(초기 예 500·1,000원). 직원이 증빙을 확인하고 수수료 500원을 직접 입력·확정할 때만 미수가 0원이 된다. 증빙이나 확인이 없으면 미수 500원이 남는다. 실제 은행 배분은 49,500원이고 수수료는 별도 조정액이다. 자동 상각은 없다.
- **환불 출금.** 동일 거래처·동액의 기존 입금 짝을 대표에게 ‘해제 후보’로만 제안한다. 환불 행만으로 미수를 늘리거나 기존 짝을 바꾸지 않는다. 대표가 확인·해제하면 그때 미수와 미배분액을 다시 계산하고 사유를 기록한다.
- **쓰기 경계.** 직원·거래처와 청구·입금은 1B와 같은 순서로 잠그고, 같은 종류는 UUID 순으로 잠근다. 은행 측에서는 실제 배분액, 청구 측에서는 배분액+확인 수수료가 각각 가용액을 넘지 않는지 검사한다. 수수료는 해당 차액 이내, 실입금은 양수여야 한다. 분류·해제·재배분·활동을 한 트랜잭션에 저장한다. 동일 키 재시도는 기존 결과, 다른 내용은 409다.
- **1B 상태 연동.** 자동 연결은 `issued`, 수동 신규 연결은 `requested/approved/issuing/issued` 및 2-2의 신규 승인 요청에서 허용한다. ‘입금으로 청구’ 때 만든 짝은 `origin=deposit_bill`로 기록한다. **반려·철회(내용 변경에 따른 무효 포함)·발행 확정 실패 시 그 상태를 기록하는 바로 그 트랜잭션에서 해당 경로의 활성 짝과 수수료를 해제**한다. 청구·입금 버전과 감사 기록도 함께 갱신한다. 웹·슬랙 반려와 발행 크론/대조에서 같은 전이 함수를 쓴다. 재호출은 이미 해제된 행을 건너뛴다. 발행 여부 불명으로 1B가 `issuing`인 동안 유지하고 완료 시 수납을 중복 생성하지 않는다. 별도로 수동 배분한 기존 청구의 거래처·금액 변경이나 취소는 연결 해제 여부를 먼저 검사한다. [1B 결재·발행](PHASE1B-DESIGN.md)

### 2-2. 입금 후 발행 — 36,000원 요청

> 오늘 입금된 금액 중에 36000원짜리 세금계산서 발행해줘. 발행 내용은 정원작업 1건, 정원 부자재 1건 각 18000원씩.

1. 지정 `invoices` 채널에서 요청을 받으면, 공개 채널에는 “입금 확인을 DM으로 보냈습니다”와 같은 안내만 남기고 연결된 요청자 DM에서 계속한다. 봇은 한국 날짜 ‘오늘’, 방향 입금, 36,000원으로 **확인 저장한 원장**을 검색한다. 수집 자료가 없으면 “오늘 가져온 자료 없음”, 조회한 자료에 일치가 없으면 “가져온 내역에서 0건”과 마지막 자료 일시를 보여 준다. 두 경우 모두 증빙 없는 입금을 만들지 않는다.
2. 결과가 하나면 입금 시각·금액·입금자명으로 찾은 거래처와 ERP의 기존 청구 후보를 제시한다. 동액이 둘이거나 거래처가 복수면 식별 가능한 최소 정보로 고르게 한다. 미등록 입금자는 거래처 검색·선택 후 진행한다. 이미 청구가 있으면 그 청구 연결을 먼저 제안한다. 전액 배분한 입금은 연결된 청구를 열고, 일부 배분한 건은 남은 금액만 별도 확인한다.
3. 선택한 36,000원 입금을 문서 총액으로 제시하고, 같은 과세유형으로 발행할지와 공급월·작성일·수신처를 확인한다. ‘오늘 입금’은 입금 조회 조건이다. 1B의 기본 작성일은 선택한 공급월 말일이고 건별 작성일은 직원이 지정한다. **과세·줄당 부가세 포함 18,000원**을 확인하면 줄별 역산 결과는 정원작업 1건 **16,364 + 1,636**, 정원 부자재 1건 **16,364 + 1,636**이다. 문서 공급가액 **32,728원**, 세액 **3,272원**, 합계 **36,000원**이다. 1B의 `reverseLineAmount`와 `lineAmounts`가 계산한다. 정확히 맞지 않는 금액·혼합 과세·미등록 수신처는 1B 질문/검증을 거친다. [슬랙 금액 해석](../../server/slack/invoice-draft.ts) · [줄별 계산](../../shared/erp-billing.ts)
4. 요청자에게 선택한 입금·거래처·두 줄·세 금액·작성일·수신처·기존 유사 청구·“36,000원 연결 및 대표 승인 요청”을 한 화면에 보인다. **‘등록하고 승인 요청’** 클릭 한 번에 1B `createAndRequest`의 트랜잭션을 확장해 초안 생성 → pending 결재와 requested 청구 → 수동 연결까지 커밋한다. 거래 ID·남은 금액·버전과 1B의 거래처/청구 지문·중복 목록이 미리보기와 다르면 전부 되돌리고 다시 선택하게 한다. 요청 키 재시도는 최초 청구·결재·짝을 돌려준다. 타인이 먼저 연결했다면 새 청구만 남는 일도 없다.
5. 지정 활성 owner의 DM/웹 승인함에서 1B대로 승인·반려한다. 수납은 위 확인 시점에 기록되고 결재가 pending이면 화면에는 **입금 완료 · 승인 대기**가 함께 보인다. 반려·철회·발행 확정 실패 시 같은 트랜잭션에서 이 짝을 해제하여 36,000원이 ‘확인 필요 · 미배분’으로 돌아온다. 반려·실패한 미발행 청구는 공급월 미수에 더하지 않는다. 발행 성공 표시는 1B 볼타 대조 결과를 따른다. [등록 확인](../../server/slack/confirmations.ts) · [승인·발행](PHASE1B-DESIGN.md)

### 2-3. 미수의 기준

- **청구별** 미수 = `invoice_total_amount − SUM(활성 짝의 실제 배분액) − SUM(활성 짝의 사람이 확정한 수수료)`. 확정 짝 0건의 합은 0원이다. 미상 청구 합계는 NULL이며 ‘금액 확인 필요’다. ‘미입금/부분 입금/입금 완료’는 이 계산으로 표시한다. 입금일은 연결된 은행 거래일로 표시하고 여러 건이면 첫·최근 입금일과 횟수를 보인다.
- **거래처별** 미수는 대상 청구별로 먼저 합산한 잔액의 합이다. 집계 기준은 `issued` 청구이며, 미발행 청구의 잔액·선입금은 ‘발행 전’에서 분리한다. 취소·이관 review는 합계에서 제외하고 각각 상태·건수를 노출한다. 금액 미상 또는 거래처 미연결 발행 건은 ‘확인 필요’ 금액/건수로 분리한다. 보관 거래처의 실제 미수도 남긴다.
- **자료 범위(확정)**. 최초 확인한 은행 자료의 시작일을 집계 시작일로 고정해 화면에 표시한다. 과거 발행분(노션 출처 또는 수집 시작 전 청구)은 대표가 실제 수납 이력을 대조할 때까지 ‘과거 수납 확인 필요’로 분리한다. 기존 입금은 증빙 행과 짝으로 확인하고, 미입금 사실도 대표가 대조한 뒤 시각과 활동을 기록한다. 미확인 청구를 전액 미수로 올리지 않는다. 현재 합계 옆에 제외 건수·마지막으로 가져온 거래일을 붙인다. 수집 자료가 전혀 없거나 대조된 대상이 없고 미확인만 있으면 ‘산출 대기’다.
- **후속 범위.** 입금 기한에 따른 경과 네 구간(1–29 / 30–59 / 60–89 / 90일 이상)은 다음 단계에서 추가한다.
- **“이번 달 미수 얼마?”**의 기본 답은 ‘이번 공급월(`supply_month`)에 발행 완료된 청구 중 **현재 남은 금액**’이다. 공급월 소속으로 거르고 실제 발행일이 다음 달이어도 그 청구의 공급월에 포함한다. 1차는 선택한 공급월의 미수와 조회 시각을 표시한다. 지난달 조회도 해당 공급월의 현재 잔액이다. 과거 월말 시점 잔액 조회는 후속 범위다.

## 3. 웹·봇 API

### 웹·봇 경로 (1C 제안)

경로 기준은 `/api/erp`다. 웹은 활성 직원 세션, JSON 쓰기·동일 출처·strict Zod·no-store, 사용자용 봇 경로는 기존 Bearer와 Slack 이벤트에서 얻은 연결 직원 식별을 검사한다. 99 서버 전용 잔액 경로는 기계 호출이므로 봇 토큰으로 인증하고 직원·권한을 인자로 받지 않는다. 이 경로는 모델 도구에 노출하지 않는다. ERP 저장소에서 권한과 잔액을 최종 검사한다. URL 쿼리·로그에 입금자명·파일명을 남기지 않는다. 아래의 검색 금액·금융 필터도 접근 로그에서 지운다. [현재 웹·봇 라우터](../../server/erp/workspace-routes.ts) · [청구 서비스](../../server/erp/billing-service.ts)

| 경로 | 계약 |
|---|---|
| `POST /bank/imports/preview`, `POST /bank/imports/confirm` | 웹은 길이 제한한 JSON(표 텍스트 또는 인코딩한 소형 파일)을 보낸다. 서버가 파싱·가림 후 행, 요약, 충돌, 만료 시각·서명된 지문을 돌려준다. 확인 시 서명된 행·명시한 중복 결정·요청 키로 재검증한다. 행을 고치면 다시 미리본다. |
| `GET /bank/imports/:id`, `GET /bank/transactions`, `GET /bank/transactions/:id` | 기간(KST 양 끝 포함)·별칭·입출금·금액·짝 상태 필터, 날짜·ID 안정 정렬과 페이지, 가져오기 근거·권한별 잔액·배분·관련 청구. |
| `GET /bank/transactions/:id/candidates`, `POST /bank/matches/confirm`, `POST /bank/matches/release` | 후보·근거·잔액·버전 조회, 청구/거래/실제 배분액 및 사람이 입력한 수수료의 일괄 확정·해제. 요청 키와 영향받는 모든 대상 버전을 검사한다. |
| `POST /bank/transactions/:id/classify`, `…/void` | owner만 ‘청구 아님’ 확정·해제 또는 거래 정정. 직원은 후보 제안만 가능하다. 은행 입금과 출금의 원본 행은 보존한다. |
| `POST /bills/:id/check-payment-history` | owner의 과거 수납 대조 확인. 수납 버전으로 동시 변경을 검사한다. |
| `GET /receivables`, `GET /receivables/clients/:id`, `GET /finance/today` | 공급월·거래처 필터, 거래처별·청구별 미수, 제외 건수와 자료 범위. 오늘 카드는 같은 집계 서비스의 요약을 받는다. |
| `GET /payple/balance`, `POST /payple/refresh` | 대표가 최근 잔액·최신성·상태를 읽거나 새 조회를 요청한다. POST는 ERP에 작업 키를 등록하고 대기를 반환한다. |
| `GET /bot/payple/refresh-requests`, `POST /bot/payple/snapshots` | 고정 IP인 99 서버 전용, ERP 봇 Bearer 인증. 대기 중인 수동 요청을 읽고 조회 결과만 전송한다. 정기 09시 요청도 같은 POST를 쓰며 키·가맹점 별칭·환경·시각·상태·잔액/오류 분류만 허용한다. |
| `GET /payple/withdrawals/:id`, `POST /payple/withdrawals`, 기존 `/approvals/:id/approve`·`…/reject`, `POST /payple/withdrawals/:id/start-manual`·`…/record-result`·`…/reconcile` | 대표의 신청·지정 결재, 관리자 수동 작업 시작 기록·결과 기록·통장 대조. `start-manual`은 승인 사용과 활동만 기록한다. 종류별로 승인 처리하며, ERP에서 페이플 출금을 호출하는 경로는 없다. |

| `GET /bot/bank/deposits`, `GET /bot/receivables` | 조회 전용 투영. 기간·금액·한정된 거래처 조건, 기본 10건·최대 20건, 전체 합·추가 결과 유무. 원본 적요·계좌 잔액·기타 출금은 응답에서 제외한다. |
| `POST /bot/bank/imports/preview`, `…/confirm` | 허가한 입력 채널·파일·직원·팀을 검증한다. 99 서버가 받은 자료를 서버측 파서로 넘기고, 등록은 버튼 처리기만 호출한다. |
| `POST /bot/bills/draft-preview`, `POST /bot/bills/create-and-request` 확장 | 기존 일반 청구 입력과 동작을 보존한다. 입금 출처가 있으면 이번 조회의 거래 ID·배분액·버전까지 포함해 미리보고, 한 번의 확인으로 2-2를 실행한다. 웹 ‘입금으로 청구’의 `POST /bank/transactions/:id/bill-preview`, `…/create-and-request`도 같은 저장 함수를 호출한다. |

읽기 실패는 ‘조회 실패’, 인증 없음 401, 권한/다른 직원의 클릭 403, 형식·금액 오류 400, 만료·중복 결정/잔액 변경 409, 과대 파일 413, 허용 형식 밖 415로 표시한다. 확인 응답 유실 시 같은 요청 키로 커밋 결과부터 확인한다. 집계는 전체 대상에 적용한 뒤 페이지를 자른다.

## 4. 화면 (폰 우선, PC 지원)

| 화면 | 폰에서 바로 확인할 것 |
|---|---|
| ERP 런처 › 오늘 | 오늘 가져온 입금 건수·합계, 확인 필요 건수, 이번 공급월 미수, 권한이 있는 사람의 예치금/조회 시각. 각 숫자를 누르면 같은 조건의 목록이 열린다. |
| 입금·은행 › 목록 | 날짜·별칭·방향·금액·상태 필터, 입금/출금 탭, 최근 거래부터 카드. 배분 잔액과 짝 상태를 함께 표시한다. 원장 거래가 없는 경우와 조회 오류에 서로 다른 안내를 쓴다. |
| 입금·은행 › 가져오기 | 파일 선택 또는 KB 표/알림 문자 붙여넣기 → 별칭·기간 선택 → 미리보기. ‘신규 N / 중복 N / 제외 N’, 읽힌 입·출금 합과 신규 저장 합을 각각 적는다. 각 행의 시각·이름·금액·잔액, 누락·충돌 사유를 원본과 대조할 수 있다. 오류 행을 고치거나 이유를 선택해 제외한 뒤 최종 합계를 다시 보여 준다. |
| 입금 상세 › 짝 맞추기 | 맨 위에 입금액·기배분·남은 금액, 아래에 거래처·청구 후보와 근거. 청구를 여러 개 골라 입력할 때마다 양쪽 잔액이 보인다. 저장 전 전체 배분 요약, 저장 후 활동에 확정자·시각. ‘입금으로 청구’, ‘청구 아님’, ‘연결 해제’를 권한에 따라 제공한다. |
| 미수금 › 거래처 › 청구 | 선택한 공급월의 거래처별 미수·미확인 건수와 마지막 자료 일시를 본다. 거래처 → 청구 → 배분 입금과 수수료 조정까지 확인한다. |
| 재무 › 페이플 예치금 | 대표가 스냅숏 잔액·조회 시각·오류를 본다. 꺼내기 상세에는 ERP 결재, 대표가 기록한 관리자 결과, 확인한 국민은행 거래를 구분해 표시한다. |

기존 ERP 셸·검색 필터·상세/활동 패턴을 쓴다. 360px에서 금액·부호·두 확인 버튼이 잘리지 않게 하고, PC는 같은 데이터의 표를 쓴다. 긴 적요는 펼침, 상태는 색과 글자로 표시한다. 입력 오류에는 해당 행으로 이동하는 링크, 통신 오류에는 재시도를 둔다. 커밋 후 오늘·거래처·청구·입금 상세 캐시를 함께 갱신한다. [ERP 셸](../../client/src/erp/WorkspaceShell.tsx) · [목록](../../client/src/erp/ErpList.tsx) · [청구 화면](../../client/src/erp/Billing.tsx)

## 5. 페이플 예치금 — 99 서버 잔액 조회·수동 꺼내기·통장 대조

simda.me의 정산금은 페이플 계정에 쌓이고 회사가 요청할 때 국민은행 통장으로 들어온다. 1차는 **잔액 스냅숏, 꺼내기 결재, 대표의 수동 실행 기록, 국민은행 대조**까지다. 적립 건별 수기 입력과 이체 API를 쓰는 서버 실행은 후속이다.

### 5-1. 등록 IP에서만 잔액 조회

| 누가·언제 | 절차와 저장 경계 |
|---|---|
| 운영 담당자·설정 시 | 99 서버가 외부에 보이는 **고정 공인 송신 IP**를 페이플 Hub 허용 목록에 등록하고 테스트/운영 등록 상태를 확인한다. 송신 IP 변경 시 다시 등록한다. 페이플 인증 정보는 **99 서버 환경 변수에만** 둔다. Vercel ERP·브라우저·슬랙 메시지에는 두지 않는다. |
| 99 서버·매일 한국 시각 09시 | 슬랙 봇 프로세스 또는 같은 서버의 별도 예약 작업이 Hub 토큰을 받고 `POST /account/remain`을 호출한다. 조사된 v2의 테스트/운영 호스트는 `demohub.payple.kr` / `hub.payple.kr`, `POST /oauth/token` 성공은 `T0000`, 60초 토큰으로 받은 잔액 성공은 `A0000`다. 읽을 값은 원화 `remain_amt`, `api_tran_dtm`은 요청 시각이다. |
| 대표·지금 조회 | 웹의 ‘지금 조회’는 ERP의 `erp_bank_operations`에 대표·`payple_refresh`·요청 키를 남긴다. 스냅숏이 없는 키만 대기 목록으로 제공한다. 99 서버가 봇 API에서 대기를 읽어 같은 함수를 실행한다. 연결이 끊기면 대기/지연과 마지막 성공 시각을 표시한다. |
| 99 서버 → Vercel ERP | 99 서버가 **결과만** `POST /api/erp/bot/payple/snapshots`로 전송한다. ERP는 `ERP_BOT_TOKEN`·허용 환경/가맹점·원화 정수·시각·결과 형식을 검증하고, 가맹점/환경/요청 키당 한 스냅숏만 저장한다. 업로드 실패 시 99 서버가 정제된 결과·키만 전송 대기로 보관해 같은 결과를 같은 키로 재전송한다. ERP가 같은 키의 다른 입력을 받으면 409로 거부한다. 오래된 응답은 최근 값·경고를 되돌리지 않는다. |
| ERP·대표 DM | 최초 성공 전에는 ‘미연결/조회 실패’, 이후 실패 시 마지막 성공 잔액·시각과 실패를 함께 표시한다. 오류·누락은 NULL, 실제 0원·음수는 그대로다. 운영에서 0원 미만에 처음 진입하거나 회복할 때 대표 DM을 한 번 보낸다. 하루 넘게 갱신되지 않으면 ‘갱신 지연’으로 표시한다. |

Vercel ERP에는 고정 송신 IP가 없다. 99 서버를 쓰면 페이플에 등록할 IP와 비밀 보관 위치가 한 곳으로 정해진다. 반면 99 서버 정지·송신 IP 변경·ERP 전송 실패 시 조회가 지연된다. 작업 재개 후 미처리 요청을 조회하고 스냅숏의 실제 조회 시각을 보존한다. 가맹점 권한·호출 한도는 운영 전 확인이 필요하다. [페이플 v2 조사 4.2·4.3장](PHASE1C-RESEARCH.md)

### 5-2. 꺼내기 결재와 사람 실행 (기본안, 사용자 답 대기)

1. **신청.** 대표가 가맹점·환경·금액·회사 수취 계좌 별칭·사유와 **통장 표시 문구 `print_content` 6자**를 확인한다. ERP가 출금 신청과 `erp_approvals.kind=payple_withdrawal` 대기 건을 함께 만들고, 이 값과 버전을 불변 스냅숏에 고정한다. 문구는 은행 원본의 칸 대조에 쓸 수 있도록 내부 6자 코드로 정한다. 이미 열린 요청과 같은 문구는 피한다.
2. **승인.** 지정 활성 대표가 1B 웹 승인함/대표 DM에서 금액·별칭·6자 문구를 대조한다. 자기승인은 사유가 필수다. 반려·철회 후에는 실행할 수 없다. 금액·계좌·문구 변경은 다시 승인받는다. 이 승인은 볼타 발행과 종류별로 구분한다.
3. **사람 실행.** 승인된 건에서 대표가 관리자 작업을 시작할 때 ERP는 한 번만 승인 사용을 기록한다. 화면에 ‘페이플 관리자에서 이 별칭·금액과 **동일한 6자 문구를 통장 표시에 입력**’하라고 안내한다. 대표가 직접 꺼내기를 요청하고, 관리자에서 확인한 완료 참조·실지급액·완료일을 ERP에 기록한다. 실행자·기록 시각은 ERP가 붙인다. 결과가 불명확하면 ‘승인 사용 · 완료 증빙 대기’로 표시하고 관리자 이력을 먼저 확인한다. ERP 승인이나 잔액 감소만으로 출금 완료를 표시하지 않는다.
4. **후속 결정.** 서버가 대기·실행을 전송하는 방식에는 별도의 사용자 결정과 계약 확인이 필요하다. 1차에는 이체 실행 API·상태 기계·그 전용 컬럼을 두지 않는다. 자동화되는 페이플 호출은 99 서버의 잔액 조회뿐이다.

### 5-3. 국민은행 입금 대조

- 입금자·적요에 페이플 또는 등록된 상호 문구가 있으면 **고객 청구 자동 연결을 차단하고 ‘확인 필요’**로 올린다. 6자 문구가 있는 출금 후보도 먼저 대조한다. 단순히 ‘페이플’이라고 적혔거나 금액만 같아서는 회사 출금으로 확정할 수 없다.
- 서버는 승인된 수동 출금의 관리자 완료 증거와 확인된 국민은행 입금을 **자동 대조**한다. 운영 환경·회사 계좌 별칭·실지급액과 날짜 범위(초기 제안은 완료일~3영업일), 스냅숏에 고정한 6자 문구가 실제로 확인된 은행 칸에서 일치해야 한다. 양방향 후보가 하나이고 기존 짝·분류가 없을 때 ‘청구 아님(페이플 출금)’을 제안한다. 은행 칸·실지급액 또는 완료 증거가 불명확하면 대표가 원자료를 확인한다. 입금과 결과 기록 중 나중 것이 도착할 때 다시 대조한다.
- **‘청구 아님’ 확정과 해제는 대표만** 할 수 있다. 대표가 대상 입금을 확인하면 출금과 거래를 잠그고 1:1 연결·`non_bill_reason=payple_withdrawal`·감사를 함께 커밋한다. 수동 해제 뒤 자동 재확정은 없다. 청구 짝·미수에는 반영하지 않는다.

## 6. 슬랙 수집·봇

### 파일·캡처 수신 → 추출 결과 미리보기 → 사람이 확인

1. **수신 지점.** 현행 `classifyEvent`는 subtype이 있거나 본문이 비면 무시하므로 글 없는 `message/file_share`도 빠진다. 일반 텍스트/subtype 필터 전에 `type=message`이고 **비어 있지 않은 `files[]`**가 있으면 `subtype=file_share`, subtype 없음, 기타 subtype 모두 같은 파일 수신 검사를 거친다. 첨부를 가진 실제 사람의 원문 이벤트인지 확인하며 자기 글·봇 글·편집/삭제 재전송으로 재등록하지 않는다. 소켓 ACK 후 실제 workspace·채널 ID/비공개 여부·연결 직원·기존 허용 목록·봇 자신 여부를 검사한다. 전용 비공개 입금 채널에서는 멘션 없이 파일 공유만으로 작동한다. 공개/외부 공유 채널·미등록 직원은 다운로드 전에 종료한다. 첨부 없는 이벤트에는 기존 멘션·스레드 응답 규칙을 적용한다. [이벤트 분류](../../server/slack/bot.ts) · [파일 조사 5장](PHASE1C-RESEARCH.md)
2. **앱 변경.** 현행 매니페스트의 `message.groups/channels/im` 구독을 활용하고 bot scope에 **`files:read`를 추가한 뒤 워크스페이스에 앱을 재설치**한다. 봇을 전용 채널에 초대하고 99 서버에서 채널 역할과 새 권한을 확인한다. 1C는 메시지의 파일 배열을 사용하므로 별도 `file_shared` 구독은 필수가 아니다. 권한 없음·검사 중인 파일은 원인을 구분해 안내한다. [매니페스트](slack-app-manifest.yml)
3. **파일 처리.** 이벤트 ID와 team/channel/message/file ID로 재전송을 거르고, 최종 중복 방지는 1장의 묶음·행 키가 맡는다. 공유한 직원이 제출자다. 필요하면 `files.info`로 메타데이터를 보완한다. 99 서버만 봇 토큰으로 원본 `url_private_download` 또는 `url_private`를 가져온다. 내부 Slack 호스팅 파일과 HTTPS `files.slack.com`만 허용하고 외부 파일·타 호스트 리다이렉트는 중단한다. 썸네일을 추출 입력으로 쓰지 않는다. 권장 시작 상한은 파일당 원본 5 MiB·표 2,000행·시트 1개·압축 해제 20 MiB이며 내보낸 파일 샘플과 서버 요청 한도로 조정한다. 큰 입력은 제한을 넘기기 전에 범위를 나누도록 안내한다.
4. **엑셀·CSV·텍스트.** 서버가 MIME·확장자·실제 바이트를 대조한 뒤 지원 형식 파서로 읽는다. 표 머리말에서 계좌번호/예금주/지점 등 불필요한 칸을 버린다. 인용 CSV, 날짜 셀, 천 단위 표시·빈 칸·인코딩·최신순 정렬을 검증한다. 샘플을 미리 요청하지 않고, 읽을 수 있는 파일에는 1장의 머리글 매핑 미리보기를 제공한다. XLSX는 `exceljs`, 구형 XLS·HTML형 XLS는 **SheetJS 공식 CDN 배포본 0.20.3만** 쓴다. npm의 `xlsx`(0.18.5)는 금지한다. 새 의존성은 Claude가 설치·고정하며 작업자는 설치할 수 없다. 첫 파일에서 바이트와 머리글 대응을 함께 고정한다. 수식·매크로·외부 링크를 실행하지 않는다. 미지원 형식·암호 파일에는 표준 CSV/PNG 재공유를 안내한다. KB 알림 문자는 **사람이 붙여넣는 입력**으로 처리한다. 누락 가능한 은행 통지와 연도 없는 날짜는 전체 거래 증빙으로 간주하지 않으며 필요한 연도·별칭을 확인받는다. 자동 문자 전달은 계획서 2단계다. [조사 1·3장](PHASE1C-RESEARCH.md)
5. **캡처.** 직원은 거래 표만 자르고 계좌번호·불필요한 인적 사항을 가려 올린다. 서버는 허용한 PNG/JPEG 등 실제 이미지 형식·픽셀 크기를 확인하고 메타데이터·헤더를 제거한다. 원번호가 남았거나 안전하게 가릴 수 없으면 비전 요청 전에 가린 자료를 다시 받는다. 외부 모델에는 필요한 표 영역만 보내고 Claude 비전 전용 추출 요청은 도구 없이 제한한 행 JSON(빈 값 NULL, 불확실 표시)만 받는다. 같은 별칭·같은 기간의 엑셀이 있으면 해당 캡처 행은 저장하지 않는다. 같은 별칭·날짜·방향·금액인 기존 행과 잔액이 다른 캡처는 충돌로 올려 신규 저장을 막는다. 여러 장은 페이지 순서와 겹친 행을 대조한다. 잘린 숫자·불확실한 부호·날짜가 남으면 6번에 따라 대표 검수로 보낸다. 개인 계좌번호가 든 적요는 8장 규칙으로 가린다. [비전 조사 2장](PHASE1C-RESEARCH.md)
6. **확인.** DM/웹 미리보기에서 권한별로 기간·건수·합계·중복과 충돌을 확인한다. 캡처는 날짜순으로 연속된 **모든 행의 직전 잔액 + 입금 − 출금 = 다음 잔액**을 검산한다. 1행뿐이거나 시작 잔액 부재·잘린 행·누락·수치 불일치로 검산이 안 되면 저장을 차단한다. **잔액 연쇄가 맞거나 대표가 원본과 직접 대조한 경우만** 확인 버튼을 활성화한다. 대표 대조 시 확인자·대상 행·사유를 기록하고 수정본을 다시 미리본다. 이 관문 뒤에도 사람의 최종 확인이 필요하며 충돌과 엑셀 우선 규칙은 그대로 적용한다.
7. **등록.** 대표 검수가 필요한 직원 제출 묶음은 원본을 공개하지 않고 담당 대표의 별도 DM/웹 미리보기로 넘긴다. 제출자와 확인자를 각각 기록하며, 확인 버튼은 지정된 검수자에게만 유효하다. 행 추출·파일 게시·메시지 수신 ACK는 저장 효과가 없다. 확인 전 원본은 처리 메모리에서 추출 직후 폐기하고, 가린 미리보기는 요청자 브라우저/99 서버 메모리에서 최대 10분 유지한다. ERP가 발급한 서명으로 팀·직원·원래 파일·별칭·가린 행·요약·만료·수정본 지문을 묶고, 클릭은 원래 DM/메시지 및 지정 검수자와 대조한다. ‘취소’, 타인 클릭, 만료·봇 재시작은 원장 변화 0건이다. 확인 성공 때만 묶음·거래·건수·감사를 한 트랜잭션에 저장한다. [기존 등록 확인 버튼](../../server/slack/confirmations.ts)

### 채널과 역할

**신설하는 비공개 ‘입금’ 채널에서만 슬랙 은행 원본을 받는다.** 사용자가 채널을 만든 뒤 전달하는 ID를 99 서버의 `channel-roles.json`에 새 역할 `deposits`로 등록하고 봇을 초대한다. ID 등록 전에는 파일 수신을 열지 않는다. 공개 세금계산서 채널은 기존 청구 업무와 입금 질문의 DM 전환만 담당하며, 은행 원본은 수신·다운로드하지 않는다. [슬랙 채널 결정](SLACK-BOT.md)

| 슬랙 위치·역할 | 노출할 도구 / 응답 |
|---|---|
| 지정 비공개 입금 채널(`deposits`), 연결된 직원 DM의 재무 작업 | `find_deposits` 입금 조회, `create_bill_from_deposit` 미리보기, `find_receivables` 미수 조회. 파일 수신은 1차에 지정 채널만. 직원별 등록 버튼·후보 상세는 DM으로 보낸다. |
| `invoices` | 공개 채널의 기존 청구 도구를 유지한다. 공개 입금 질의는 DM으로 전환한 뒤 최소한의 후보와 미리보기를 호출한다. 기존 1B 진입점에서 연결된 직원의 비공개 재무 작업으로 넘긴다. 도구 결과, 파일명, 입금자명, 동액 후보 수, 거래처별 미수는 공개 메시지·스레드·모델 맥락 어디에도 반환하지 않는다. |
| `ceo` / `payments` | 1차에 추가하는 슬랙 역할은 `deposits` 하나다. CEO·채널/결제 담당의 은행·미수·예치금 도구 확장은 후속이다. 대표의 부족 DM은 시스템 알림이다. |
| `clients`, 기타 공개/미등록 채널, 미연결 사용자 | 재무 도구를 노출하지 않는다. 거래처 담당에는 ERP 미수 화면 링크만 안내한다. 연결되지 않은 DM에는 직원 연결 방법만 안내한다. |

역할 이름은 ERP의 권한을 부여하지 않는다. 서버는 신뢰한 봇이 이벤트에서 얻은 워크스페이스·채널·사용자 문맥과 ERP 직원 연결을 검사한다. 모델이 전달한 직원 ID·임의 UUID·권한값으로 읽거나 저장할 수 없다. 은행 질의는 공개 채널의 일반 대화 맥락 수집 전에 DM으로 전환한다. 비공개 입금 채널 이력이나 파일 추출 내용을 일반 대화 프롬프트에 합치지 않는다. 1C 배포 시 `invoice-draft.ts`의 “입금 내역은 아직 ERP에서 볼 수 없습니다”와 역할별 예정 문구를 실제 권한·자료 상태에 맞게 바꾼다. [역할](../../server/slack/roles.ts) · [청구 초안](../../server/slack/invoice-draft.ts)

## 7. 작업 묶음·테스트·완료 조건

| 순서·배포 단위 | 기능을 열 수 있는 조건 | 배포 후 확인 |
|---|---|---|
| 1. 은행 원장·웹 가져오기 | 가져오기 묶음·행·권한·미리보기. 머리글 대응, 같은 날짜/방향/금액 충돌, 엑셀 우선과 캡처 잔액 검산을 한 저장 경로에 둔다. | 잔액만 다르게 인식한 캡처와 동일 기간 엑셀 재업로드가 새 입금을 만들지 않는다. |
| 2. 짝 맞춤·미수 | 첫 자료 수동 대조 후 강한 증거가 있는 자동 확정만 연다. 후보·부분·합산·수수료·환불, 대표 전용 분류, 공급월 미수를 배포한다. | 웹에서 실입금과 수수료를 분리해 계산하고, 이름·금액만 맞는 건은 제안으로 남는다. |
| 3. 슬랙 파일·입금 후 발행 | `files:read` 재설치·비공개 `deposits` 등록·99 서버 봇 반영. 파일 확인, 2줄 청구와 입금 짝 생성, 1B 반려·철회·확정 실패 시 원자적 해제를 연결한다. | 36,000원 등록은 청구·짝·승인 요청 각 1건. 반려하면 같은 36,000원이 다시 미배분으로 보인다. |
| 4. 페이플 잔액(99 서버)·꺼내기 결재·통장 대조 | 99 서버 송신 IP 등록·09시/수시 조회·ERP 봇 API 결과 수신, 1B 결재 종류 확장, 관리자 수동 실행과 은행 대조. | 대표가 스냅숏을 조회하고 부족 DM을 받는다. 승인한 6자 문구·실지급액과 국민은행 입금이 일치하는지 확인한 뒤 대표만 ‘청구 아님’을 확정한다. |

**첫 국민은행 파일 처리(1·3번 묶음).** 별도 샘플은 요청하지 않는다. 사용자가 비공개 ‘입금’ 채널에 첫 실제 파일을 올리면 검수자가 머리글 매핑과 해당 권한으로 볼 수 있는 행·합계를 미리보기에서 대조한다. 출금·잔액을 포함하는 자료의 검수는 대표가 맡는다. 모르는 칸은 검수자가 지정하고 다시 미리보며, 대응이 풀리지 않으면 거래는 0건 저장한다. 이후 Claude는 **구조만** 확인한다. 파일 종류·인코딩·머리글 행과 열 이름·날짜/금액 자료형·입출금 부호만으로 버전 있는 칸 대응표와 가상 값 테스트를 고정한다. 원본, 실제 이름·금액·계좌번호는 개발 자료에 넣지 않는다. 다음 파일에서 머리글이 바뀌면 같은 확인 절차로 돌아간다.

각 묶음은 해당 SQL → 호환 서버 → 웹/봇 순으로 배포한다. 문제가 생기면 해당 가져오기·자동 연결·봇/예치금 조회만 끄고 저장된 원장과 1B 웹 결재를 유지한다. 이미 배분이 생긴 뒤 되돌릴 때는 기존 1B의 배분 보호 검사까지 이전 버전으로 내리지 않는다.

| 검증 묶음 | 통과 예시 |
|---|---|
| 은행 파싱·중복 | XLSX/구형 XLS/HTML형 XLS·CSV, 머리글 순서 변경·미인식·가림. 같은 별칭/일자/방향/금액에 잔액·시각이 다른 자료는 충돌. 동일 기간 엑셀 우선, 캡처가 먼저인 경우와 동시 등록도 이중 삽입 0건. |
| 파일·캡처 | 글 없는 file_share, subtype 없는 첨부, 다른 subtype의 첨부, 봇 글·타 채널. 연쇄 일치+사람 확인은 저장, 불일치·검산 불가는 대표 원본 대조 전 0건. 취소·버튼 만료·중복 클릭·권한 변경·기존 짝 있는 정정을 검증한다. |
| 짝·미수 | 이름+동액+30일+유일 청구만으로 자동 확정 0건. 정확한 청구번호·검증된 계좌 별칭, 10자 잘림·개인명·법인 표기 생략, 페이플/상호 차단, 오래된 공급월부터 유일/복수 합산, 500·1,000원 수수료 확인 전후, 환불 출금 후 대표 해제 전후. 실제 입금 배분 합과 수수료를 별도 검산한다. |
| 입금 후 발행 | KST 경계, 36,000원 후보 0/1/여럿, 18,000원 두 줄의 세액·동시 등록·재시도. 웹/슬랙 반려·철회, 발행/대조 작업의 확정 실패, 미결 응답 각각에서 활성 짝·미배분·활동을 확인한다. 상태 전이 도중 오류가 나면 양쪽이 함께 롤백돼야 한다. |
| 99 서버·페이플 | 고정 IP 미등록·자격 오류·0/음수·지연, 99 서버 중단/재개, 봇 토큰 거절, 같은 결과 재전송·늦은 응답, 09시와 버튼 중복, 대표 DM 중복 방지. Vercel·웹·Slack에 페이플 키가 없어야 한다. |
| 수동 꺼내기·권한 | 반려/구버전은 관리자 작업 안내 차단. 자기승인 사유, 동일한 6자 문구, 관리자 완료 증거와 은행 입금 선후, 동일 금액 여러 건, 수수료 차이. 직원의 ‘청구 아님’ API는 403. 1B 승인이 출금 호출을 만들지 않으며 페이플 결재가 볼타 발행을 만들지 않는다. |
| 공통 | 폰 360px와 PC에서 같은 공급월의 ERP·봇 총액 일치, 자료 없음·0원·미확인 구분, 비공개 원본/활동 로그·RLS 검사. 구현 때 타입 검사·기존 ERP/슬랙 테스트·웹/봇 빌드를 수행한다. |

**인수 기준.** 동일한 확정 자료로 대표가 폰에서 본 ‘이번 달 미수’가 봇의 답과 1원까지 맞고, 두 곳 모두 기준월·제외 건수·마지막 자료 일시를 보여 준다. 36,000원 사례는 연결된 청구·결재를 실제로 다시 열어 내용과 금액을 대조한다. 페이플은 관리자 화면과 같은 시점·가맹점의 잔액을 확인하고, 승인한 한 건의 실제 출금 근거와 국민은행 입금을 다시 열어 ‘청구 아님(페이플 출금)’ 및 청구 미수 불변을 확인한다.

## 8. 보안·개인정보·감사

| 대상 | owner | member |
|---|---|---|
| ERP 입금·미수 | 전체 원장·출금·계좌 잔액, 가져오기·배분/해제·정정, 과거 대조 | 입금·관련 거래처/청구·미수 조회, 가져오기, 수동 배분/해제·수수료 입력·후보 제안·승인 요청. ‘청구 아님’ 확정·해제는 대표만 가능하다. 상시 출금 목록·계좌 잔액은 숨긴다. |
| 가져오기 검수 | 전체 행 대조 | 본인 제출 자료의 입금행과 입금 건수·합계만 검수한다. 출금행·출금 합계·거래 후 잔액은 미리보기와 확인 응답에서도 대표에게만 제공한다. 출금이 섞여 있거나 잔액 확인이 필요한 묶음은 대표가 별도 미리보기로 검수·확정한다. |
| 페이플·승인 | 예치금 스냅숏, 꺼내기 신청, 지정 결재·수동 실행 결과 기록·은행 대조 및 분류 확정 | 직원은 입금·미수, 본인 업로드 검수, 청구 승인 요청을 이용한다. 은행 행에서 ‘청구 아님’은 보이되 페이플 잔액·내역·출금 근거 상세는 대표만 연다. |

**슬랙 원본 공개 범위.** 비공개 ‘입금’ 채널의 멤버는 대표·재무 담당으로 제한한다. 이 채널에서 국민은행 엑셀 원본과 캡처를 받으며, 모든 채널 멤버는 파일 자체를 열 수 있다. ERP 직원의 출금·잔액 가림은 ERP와 봇 결과에 적용된다. 원본의 열람 범위와 가릴 항목을 올리기 전에 채널에 안내한다.

- 은행 인증서·OTP·계좌번호를 수집하지 않는다. 자료 머리글의 계좌번호, 상대방 계좌 칸, 예금주 주소 등은 버린다. 적요·메모·입금자 문자열·파일명 속 계좌 패턴(하이픈·공백을 포함한 긴 숫자 등)은 서버가 **[계좌 가림]**으로 치환한 뒤 검증한다. 다른 사람 계좌도 같다. 남은 의심 값은 재입력을 받는다. 직원이 쓰는 자유문자에는 기존 `containsAccountNumber`·`safeNote`를 적용하고 구조화된 금액·시각은 별도로 검증한다. 원본 자유문자를 중복 키/감사에 복사하지 않는다. [1A 규칙](PHASE1A-DESIGN.md) · [입력 검증](../../shared/erp-validation.ts)
- **원본 수명.** ERP/99 서버의 원본 영구 보관 기간은 **0일**이다. 스트리밍/메모리로 처리하고 요청 종료·오류에도 폐기한다. 업로드 모듈·역프록시·오류 수집·백업에 본문이 남지 않게 설정한다. Slack에 직원이 올린 원본은 별도 사본이다. 사용자가 Slack 보존 기간을 **워크스페이스 정책상 가능한 최단 기간**으로 직접 설정한다. 봇에는 사용자가 올린 파일을 삭제할 권한이 없어 처리 뒤에도 원본은 Slack에 남는다고 안내한다. 자동 파기가 불가능하면 확인 후 게시자가 원본을 지우는 운영 절차를 둔다. 회계 증빙 보존이 필요한 원본은 회사의 접근 통제된 증빙 보관소에서 계획서 기준에 따라 관리한다. [계획서 8장](PLAN-v2.md)
- **캡처 저장 조건.** 엑셀이 있는 구간의 캡처 행은 저장하지 않는다. 나머지는 연쇄 검산이 맞거나 대표가 원본과 대조한 기록이 있어야 하며, 어느 경우든 최종 확인 뒤에만 원장에 넣는다.
- **비전 경계.** 가린 표 영역만 허용된 Claude 처리 경로에 일회 전송한다. 운영자가 금융 캡처에 대한 모델 공급자·프록시의 저장·이용 조건을 확인하기 전에는 캡처 경로를 닫고 표 파일을 받는다. 일반 대화의 자동 폴백으로 금융 이미지를 다른 처리 경로에 전달하지 않는다.
- **로그.** HTTP/소켓/모델/PG 로그·APM·오류 본문에 원본 바이트·행 JSON·입금자명·적요·거래액·잔액·파일명·비공개 URL·계좌번호·토큰·자격·Authorization·OCR 입출력을 남기지 않는다. 기술 로그는 내부 요청 ID·정제한 상태 코드·건수·소요 시간만 쓴다. 활동에는 접근 직원/시각/경로, 묶음/거래/청구/짝 ID, 자동 규칙, 동작·확정/해제 및 사유 코드만 남긴다. 재무 담당자가 배분액을 볼 때는 권한 있는 원장 행에서 읽는다. 접속 기록은 계획서 기준 1년 이상·월 1회 점검, 회계 원장 보존/파기 기산점은 증빙 담당자가 확인한다.
- 브라우저·슬랙 모델에 은행/페이플/DB 자격을 전달하지 않는다. 서버는 매 요청 직원 활성 상태와 역할을 검증하고 일반 활동·‘오늘’·봇 요약·내보내기 경로에도 같은 필드 제한을 적용한다. 확인 토큰은 원본 데이터를 담지 않고 짧은 수명·직원 바인딩을 갖는다. 신규 표의 소유권·RLS·클라이언트 역할 권한은 9장에서 점검한다.

## 9. 운영 DB 변경 SQL 초안과 반영 규칙

아래는 **미실행 SQL 초안**이다. 새 원장과 열을 추가한다. 1B 공통 결재의 종류 확장에는 단일 종류 CHECK와 청구 FK의 NOT NULL 교체가 필요하며, 같은 트랜잭션에서 새 제약을 먼저 검증한다. 원장·변경 요청은 1번 묶음, 고정 입금자 별칭·짝·공급월 미수는 2번, 예치금은 4번에 속한다. 배포 시 해당 부분과 그 권한 검사만 골라 각각 한 트랜잭션으로 묶는다. 구현 담당자는 Drizzle 정의에서 `npx drizzle-kit export --dialect postgresql --schema shared/erp-schema.ts`로 차이를 확인한다. 사용자 확인 후 운영 담당자가 simda 프로젝트에 `simda_app`으로 반영한다. **`drizzle-kit push`·Supabase `apply_migration` 금지.** 기존 1B 생성 열·결재 트리거·발행 데이터를 보존한다. [1A 9장](PHASE1A-DESIGN.md) · [1B 운영 SQL 예](PHASE1B-03.sql)

```sql
BEGIN;
DO $$
BEGIN
  IF current_user <> 'simda_app' THEN
    RAISE EXCEPTION 'simda_app 연결이 필요합니다';
  END IF;
END $$;

CREATE TABLE public.erp_bank_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_alias text NOT NULL CHECK (account_alias IN ('주거래','기타')),
  origin text NOT NULL CHECK (origin IN ('web','slack')),
  input_kind text NOT NULL CHECK (input_kind IN ('sheet','csv','image','paste','sms')),
  source_label text NOT NULL, slack_file_id text,
  source_sha256 text NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  parser_version text NOT NULL,
  image_check text CHECK (image_check IN ('chain_ok','owner_original')),
  CHECK ((input_kind = 'image') = (image_check IS NOT NULL)),
  submitted_by uuid NOT NULL REFERENCES public.erp_staff(id),
  submitted_at timestamptz NOT NULL,
  confirmed_by uuid NOT NULL REFERENCES public.erp_staff(id),
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  period_from date NOT NULL, period_to date NOT NULL,
  seen_count integer NOT NULL, inserted_count integer NOT NULL,
  duplicate_count integer NOT NULL, skipped_count integer NOT NULL,
  inserted_in_won bigint NOT NULL, inserted_out_won bigint NOT NULL,
  UNIQUE (account_alias, source_sha256), UNIQUE (id, account_alias),
  CHECK (period_from <= period_to AND submitted_at <= confirmed_at),
  CHECK (least(inserted_count, duplicate_count, skipped_count) >= 0
         AND seen_count = inserted_count + duplicate_count + skipped_count),
  CHECK (least(inserted_in_won, inserted_out_won) >= 0)
);

CREATE TABLE public.erp_bank_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  import_id uuid NOT NULL, account_alias text NOT NULL,
  source_row integer NOT NULL CHECK (source_row > 0),
  traded_on date NOT NULL, traded_time time(0),
  time_precision text NOT NULL CHECK (time_precision IN ('day','minute','second')),
  direction text NOT NULL CHECK (direction IN ('in','out')),
  amount bigint NOT NULL CHECK (amount BETWEEN 1 AND 9007199254740991),
  balance_after bigint CHECK (balance_after BETWEEN -9007199254740991 AND 9007199254740991),
  party_label text, memo_masked text,
  key_kind text NOT NULL CHECK (key_kind IN ('bank_ref','composite','weak')),
  base_key text NOT NULL CHECK (base_key ~ '^[0-9a-f]{64}$'),
  occurrence integer NOT NULL DEFAULT 1 CHECK (occurrence >= 1),
  non_bill_reason text CHECK (non_bill_reason IN ('internal','pg','loan','other','payple_withdrawal')),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  voided_by uuid REFERENCES public.erp_staff(id), voided_at timestamptz,
  corrects_id uuid REFERENCES public.erp_bank_transactions(id),
  FOREIGN KEY (import_id, account_alias) REFERENCES public.erp_bank_imports(id, account_alias),
  UNIQUE (import_id, source_row),
  CHECK ((traded_time IS NULL) = (time_precision = 'day')),
  CHECK (non_bill_reason IS NULL OR direction = 'in'),
  CHECK ((voided_at IS NULL) = (voided_by IS NULL))
);
CREATE UNIQUE INDEX erp_bank_active_key ON public.erp_bank_transactions
  (account_alias, base_key, occurrence) WHERE voided_at IS NULL;
CREATE INDEX erp_bank_lookup ON public.erp_bank_transactions
  (account_alias, traded_on, direction, amount) WHERE voided_at IS NULL;

CREATE TABLE public.erp_bank_operations (
  request_key uuid PRIMARY KEY, staff_id uuid REFERENCES public.erp_staff(id),
  action text NOT NULL, input_digest text NOT NULL CHECK (input_digest ~ '^[0-9a-f]{64}$'),
  result_ids uuid[] NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.erp_bank_payer_aliases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bank_alias text NOT NULL UNIQUE,
  client_id uuid NOT NULL REFERENCES public.erp_clients(id),
  verified_by uuid NOT NULL REFERENCES public.erp_staff(id), verified_at timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz
);
ALTER TABLE public.erp_bank_transactions ADD COLUMN payer_alias_id uuid REFERENCES public.erp_bank_payer_aliases(id);
ALTER TABLE public.erp_bills ADD COLUMN payment_history_checked_at timestamptz,
  ADD COLUMN payment_version bigint NOT NULL DEFAULT 1 CHECK (payment_version > 0);
CREATE TABLE public.erp_bill_bank_matches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bank_id uuid NOT NULL REFERENCES public.erp_bank_transactions(id),
  bill_id uuid NOT NULL REFERENCES public.erp_bills(id),
  allocated_amount bigint NOT NULL CHECK (allocated_amount BETWEEN 1 AND 9007199254740991),
  fee_won bigint NOT NULL DEFAULT 0 CHECK (fee_won BETWEEN 0 AND 9007199254740991),
  origin text NOT NULL CHECK (origin IN ('match','deposit_bill')),
  origin_approval_id uuid,
  FOREIGN KEY (bill_id, origin_approval_id) REFERENCES public.erp_approvals(bill_id, id),
  CHECK ((origin = 'deposit_bill') = (origin_approval_id IS NOT NULL)),
  method text NOT NULL CHECK (method IN ('auto','manual')),
  evidence text CHECK (evidence IN ('bill_number','verified_payer_alias')),
  rule_version text,
  confirmed_by uuid REFERENCES public.erp_staff(id),
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  released_by uuid REFERENCES public.erp_staff(id), released_at timestamptz,
  release_reason text CHECK (release_reason IN ('wrong_bill','wrong_amount','correction','refund',
    'bill_rejected','bill_withdrawn','bill_failed','other')),
  CHECK ((method = 'auto' AND confirmed_by IS NULL AND rule_version IS NOT NULL
          AND evidence IS NOT NULL AND fee_won = 0 AND origin = 'match')
      OR (method = 'manual' AND confirmed_by IS NOT NULL)),
  CHECK ((released_at IS NULL AND released_by IS NULL AND release_reason IS NULL)
      OR (released_at IS NOT NULL AND release_reason IS NOT NULL AND
        (released_by IS NOT NULL OR (origin = 'deposit_bill' AND release_reason IN ('bill_rejected','bill_withdrawn','bill_failed'))))),
  CHECK (released_at IS NULL OR released_at >= confirmed_at)
);
CREATE UNIQUE INDEX erp_bank_pair_active ON public.erp_bill_bank_matches
  (bank_id, bill_id) WHERE released_at IS NULL;
CREATE INDEX erp_bill_bank_active ON public.erp_bill_bank_matches
  (bill_id, bank_id) WHERE released_at IS NULL;

CREATE TABLE public.erp_payple_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_alias text NOT NULL, environment text NOT NULL CHECK (environment IN ('test','live')),
  request_key text NOT NULL, requested_at timestamptz NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT now(), provider_as_of timestamptz,
  state text NOT NULL CHECK (state IN ('ok','error')),
  balance_won bigint CHECK (balance_won BETWEEN -9007199254740991 AND 9007199254740991),
  currency text CHECK (currency = 'KRW'), error_kind text,
  alert_kind text CHECK (alert_kind IN ('negative','recovered')),
  alert_state text CHECK (alert_state IN ('pending','sent')),
  UNIQUE (environment, merchant_alias, request_key),
  CHECK ((state = 'ok' AND balance_won IS NOT NULL AND currency IS NOT NULL AND error_kind IS NULL)
      OR (state = 'error' AND balance_won IS NULL AND currency IS NULL AND error_kind IS NOT NULL)),
  CHECK ((alert_kind IS NULL) = (alert_state IS NULL)),
  CHECK (alert_kind IS NULL OR (state = 'ok' AND environment = 'live'))
);
CREATE INDEX erp_payple_latest ON public.erp_payple_snapshots
  (environment, merchant_alias, requested_at DESC, id);

-- 사람 실행의 증거만 저장한다. 출금 API 실행 상태는 두지 않는다.
CREATE TABLE public.erp_payple_withdrawals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  environment text NOT NULL CHECK (environment IN ('test','live')),
  merchant_alias text NOT NULL, account_alias text NOT NULL CHECK (account_alias = '주거래'),
  amount_won bigint NOT NULL CHECK (amount_won BETWEEN 1 AND 9007199254740991),
  print_content text NOT NULL CHECK (char_length(print_content) = 6 AND print_content = btrim(print_content)),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  manual_ref text, net_to_bank_won bigint CHECK (net_to_bank_won BETWEEN 1 AND 9007199254740991),
  completed_on date, recorded_by uuid REFERENCES public.erp_staff(id), recorded_at timestamptz,
  bank_id uuid UNIQUE REFERENCES public.erp_bank_transactions(id),
  UNIQUE (environment, merchant_alias, manual_ref),
  UNIQUE (environment, merchant_alias, print_content),
  CHECK (num_nonnulls(manual_ref, net_to_bank_won, completed_on, recorded_by, recorded_at) IN (0,5)),
  CHECK (bank_id IS NULL OR (manual_ref IS NOT NULL AND environment = 'live'))
);

-- 1B 결재 원장을 같은 트랜잭션에서 두 kind로 확장한다.
ALTER TABLE public.erp_approvals
  ADD COLUMN withdrawal_id uuid REFERENCES public.erp_payple_withdrawals(id),
  ADD CONSTRAINT erp_approval_request_v2 CHECK (
    ((kind = 'tax_invoice_issue' AND bill_id IS NOT NULL AND withdrawal_id IS NULL)
     OR (kind = 'payple_withdrawal' AND withdrawal_id IS NOT NULL AND bill_id IS NULL))
    AND target_version > 0 AND jsonb_typeof(snapshot) = 'object'
    AND snapshot_total BETWEEN 1 AND 9007199254740991
  ) NOT VALID;
ALTER TABLE public.erp_approvals VALIDATE CONSTRAINT erp_approval_request_v2;
ALTER TABLE public.erp_approvals
  ALTER COLUMN bill_id DROP NOT NULL, DROP CONSTRAINT erp_approval_request;
CREATE UNIQUE INDEX erp_approval_one_withdrawal ON public.erp_approvals (withdrawal_id)
  WHERE kind = 'payple_withdrawal' AND state IN ('pending','approved','consumed');
-- 기존 트리거는 기존 모든 불변 칸을 계속 보호한다. 신규 출금 대상의 변경도 막는다.
CREATE FUNCTION public.erp_keep_withdrawal_target() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.withdrawal_id IS DISTINCT FROM OLD.withdrawal_id THEN
    RAISE EXCEPTION '출금 결재 대상을 바꿀 수 없습니다';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.erp_keep_withdrawal_target() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER erp_keep_withdrawal_target BEFORE UPDATE OF withdrawal_id ON public.erp_approvals
  FOR EACH ROW EXECUTE FUNCTION public.erp_keep_withdrawal_target();

ALTER TABLE public.erp_bank_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.erp_bank_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.erp_bank_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.erp_bill_bank_matches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.erp_payple_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.erp_bank_payer_aliases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.erp_payple_withdrawals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.erp_bank_imports, public.erp_bank_transactions,
  public.erp_bank_operations, public.erp_bill_bank_matches, public.erp_payple_snapshots,
  public.erp_bank_payer_aliases, public.erp_payple_withdrawals
  FROM PUBLIC, anon, authenticated;

-- 반영 담당자가 아래 검사 결과를 확인하고 통과할 때만 COMMIT.
WITH target(name) AS (VALUES ('erp_bank_imports'), ('erp_bank_transactions'),
  ('erp_bank_operations'), ('erp_bill_bank_matches'), ('erp_payple_snapshots'), ('erp_bills'),
  ('erp_bank_payer_aliases'), ('erp_payple_withdrawals'), ('erp_approvals'))
SELECT t.name, pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity AS rls,
  EXISTS (SELECT FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = t.name) AS has_policy,
  EXISTS (SELECT FROM (VALUES ('anon'),('authenticated')) r(role_name)
    CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('DELETE'),('TRUNCATE'),
                       ('REFERENCES'),('TRIGGER')) v(priv)
    WHERE has_table_privilege(r.role_name, c.oid, v.priv)) AS client_has_privilege
FROM target t LEFT JOIN pg_class c ON c.oid = to_regclass('public.' || t.name);
-- 점검 통과 시 운영자가 별도로 실행: COMMIT;
-- 불일치 시: ROLLBACK;
```

- **검사와 복구.** 적용 대상 모두 존재, 소유자 `simda_app`, RLS true, 새 표 정책 없음, anon/authenticated 유효 권한 0을 트랜잭션 안에서 확인한다. 하나라도 다르면 롤백하고 커밋 후에도 별도 연결로 재확인한다. 위 COMMIT은 운영자가 검사 후 실행하는 마지막 문장이다. 기존 표에 대한 권한 확대, 삭제·덮어쓰기, 미수 일괄 초기값은 없다.
- **행 간 합계는 서비스 트랜잭션의 책임이다.** 모든 쓰기 경로가 같은 부모 행을 잠근 후 합을 읽고, 새 짝·버전 증가·감사·변경 요청 결과를 함께 저장한다. 동일 요청은 직원+내용 지문까지 일치해야 재사용한다. 자동은 시스템 actor와 규칙 버전을 기록한다. 배분된 청구 금액/거래처 변경은 기존 1B 쓰기 함수에서도 막는다. 일반 화면과 봇의 SQL은 활성 짝을 청구별로 먼저 합산한 뒤 청구에 LEFT JOIN한다. 많은 짝/다른 조인으로 청구 합계가 중복되지 않도록 한다.
- **캡처 검증.** 확인 시 ERP가 현재 데이터로 같은 계좌·기간의 엑셀, 동일 날짜·방향·금액 후보 및 잔액 연쇄를 다시 검사한다. `image_check=owner_original`이면 확인자의 현재 역할이 owner인지 확인한다. 검증 근거는 클라이언트가 보낸 플래그를 그대로 채택하지 않는다.
- **공통 결재 호환.** 1B 원장의 청구 FK·발행 시도 FK·기존 스냅숏 불변 트리거를 유지한다. 위에서 기존 청구 행을 새 CHECK로 검증한 뒤 단일 종류 제한과 청구 FK의 NOT NULL만 교체한다. 출금 신청마다 승인 대상 ID와 스냅숏을 불변으로 묶고, 대표가 수동 작업을 시작하면 1B 승인 사용과 그 활동을 한 번만 기록한다. 출금 API를 실행하는 작업으로 연결하지 않는다. 웹 승인함·슬랙 DM·알림 재송달은 종류에 따라 청구 또는 출금 대상을 읽는다. 볼타 발행 선점·복구 크론에는 `kind='tax_invoice_issue'` 조건을 둔다. 새 kind를 읽을 수 있는 서버와 봇을 배포한 뒤에만 출금 신청을 열고, 롤백 시 신규 신청부터 닫는다. [기존 1B 제약과 불변 트리거](PHASE1B-01.sql)
- **운영 검산.** 은행 거래별 실제 배분 합 ≤ 입금액, 청구별 실제 배분+확인 수수료 합 ≤ `invoice_total_amount`, 출금·무효·청구 아님의 활성 짝 0건을 검사한다. 입금 기반 1B 전이 시 해당 `origin_approval_id`의 활성 짝 해제·수수료 복원·버전·감사를 함께 커밋한다. 회수 가능한 발행 오류는 확정 실패와 구분한다. 페이플 분류는 대표 대조에서만 출금과 거래를 잠그고 관리자 완료 증거·고정된 6자·금액·별칭·고유성을 확인한 뒤 `bank_id`와 입금 사유를 함께 기록한다. 대표 해제 시 양쪽을 풀고 이력을 남긴다.

## 10. 결정된 사항과 남은 질문

### 결정됨

| 항목 | 운영 기준 |
|---|---|
| 은행 원본 채널 | 신설 비공개 ‘입금’ 전용. 사용자가 개설 후 ID를 전달하면 `channel-roles.json`에 `deposits`로 등록한다. 공개 세금계산서 채널에서는 원본을 받지 않는다. |
| 국민은행 파일 | 샘플 선요청 없이 첫 실제 업로드 때 칸을 확정한다. 머리글 이름 기반 매핑 → 낯선 칸 미리보기·사람 확인 → Claude가 구조만 확인해 대응표 고정. |
| 권한·원본 보존 | ‘입금’ 채널 멤버는 대표·재무 담당으로 제한한다. 멤버는 Slack 원본을 볼 수 있고 봇은 사용자 파일을 삭제할 수 없다. ERP 원본 0일, Slack 보존은 사용자가 가능한 최단으로 설정한다. ERP 직원은 입금·공급월 미수·본인 제출 검수까지, 출금·잔액·예치금과 ‘청구 아님’ 확정은 대표만 가능하다. |
| 입금·미수 | 첫 자료를 사람이 대조한 뒤 자동 확정을 켠다. 별칭·전액·작성일 30일·유일 청구에 더해 적요의 정확한 청구번호 또는 확인된 고정 상대 계좌 별칭이 있어야 한다. 이름·금액만으로는 제안까지다. 최초 은행 자료 시작일부터 공급월 미수를 집계하고 이전 청구는 대표 대조 뒤 포함한다. 노션은 0건으로 이관을 생략한다. |
| 예치금·출금 | 페이플 계정에 쌓인 정산금 잔액은 고정 IP 99 서버가 한국 시각 09시·대표 요청 시 조회하고 결과만 ERP에 올린다. 부족 시 대표 DM. 1차는 잔액·꺼내기 결재·사람 실행 기록·국민은행 대조까지다. |

### 남은 질문

**대표가 ERP에서 승인한 뒤 페이플 관리자에서 직접 꺼내고 결과를 기록하는 방식으로 시작할까요?** 사용자 답을 기다리는 동안 이 경로를 기본안으로 둔다. 서버 자동 실행은 후속 결정 사항이다.
