# ERP 1B 설계 — 청구·세금계산서 · 승인 · 노션 전환

작성 2026-11-30. **사용자 결정 반영 설계안.** 대표·박근수가 청구를 요청하고, 활성 대표가 웹이나 슬랙에서 승인하면 ERP가 그 한 건을 즉시 발행 시도한다. 청구 상세에서 볼타 발행키에 대응하는 국세청 승인번호와 실제 발행 시각을 확인하는 것이 완료 기준이다. [로드맵 5·6장](ROADMAP.md) · [계획서 2·4-1·6·8장](PLAN-v2.md) · [1A 설계](PHASE1A-DESIGN.md) · [슬랙 봇 설계](SLACK-BOT.md) · [1B 조사](PHASE1B-RESEARCH.md)

## 0. 사용 흐름

| 누가 | 어디에서 | 결과 |
|---|---|---|
| 대표·직원 | 청구 앱 또는 슬랙 | 거래처·공급월·작성일·품목·공급가액을 입력하고 과세 세금계산서 또는 면세 계산서를 선택한다. 승인 요청 시 발행할 내용을 고정한다. |
| 활성 owner | 웹 승인함 또는 승인자 슬랙 DM | 요청 내용을 확인해 승인하거나 사유를 적어 반려한다. 자기 요청은 내용을 다시 보여 주는 화면에서 사유까지 입력해야 승인된다. |
| ERP 서버 | 승인 커밋 직후 | 청구 한 건을 선점하고 참조번호를 먼저 커밋한 뒤 볼타에 발행 요청한다. 화면과 DM은 내부 승인·볼타 접수·국세청 번호 확인을 구분한다. |
| ERP 서버·대표 | 매일 한국 시각 09시 / 웹 ‘지금 다시 시도’ | 승인됐으나 미선점인 건은 발행하고, 발행 중인 건은 같은 참조로 대조한다. 접수 여부가 불분명하면 새 발행을 막는다. |

1B는 과세 세금계산서와 면세 계산서의 정발행을 지원한다. 품목은 노션과 같은 한 줄을 기준으로 설계했다. 입금·미수는 1C, 견적·계약과 정기 청구 초안은 2A에 연결한다. 수정발행·영수·단가 입력은 후속 범위다. 1B+ 읽기 MCP는 같은 조회 함수를 쓴다.

## 1. 데이터 (수파베이스 simda, Drizzle)

### erp_bills — 노션 「청구」 대응표

운영 표에는 기존 14칸과 추가 확인된 13칸이 있다. ‘계산서 발행일’은 볼타 본문의 작성일이고, 실제 발행 시각은 볼타 상세의 `issuedAt`이다. 이관기는 원본 페이지 속성을 읽는다. 크론의 `readBill`은 발행에 쓸 일부 칸만 반환하므로 청구 제목·번호·기발행 증거가 빠진다. 이관기는 알려진 27칸의 자료형을 검사하며 새 칸을 발견하면 중단한다. [노션 칸 이름](../../server/erp/notion-schema.ts) · [크론용 페이지 읽기](../../server/erp/notion-client.ts) · [기존 청구 번호 표시](../../server/slack/erp-tools.ts)

| 노션 칸 | ERP 칸 | 읽기·이관·사용 규칙 |
|---|---|---|
| 청구 | `title` | title 조각을 순서대로 합친 제목. 원본 제목이 비어 있으면 비어 있는 상태로 표시하고 신규 입력에는 제목을 받는다. |
| 청구 번호 | `bill_no` | unique_id는 접두어와 번호를 하이픈으로 결합한다. number, formula 문자열·숫자, rich_text 형식도 기존 표시값을 보존한다. 빈 원본은 NULL. 신규는 서버에서 `ERP-일련번호`를 부여하며 원본 번호 충돌을 전환 전에 검사한다. |
| 거래처 | `notion_customer_ids`, `client_id` | relation 전체 ID·순서를 보존한다. 정확히 1개이고 `erp_clients.source_id`가 일치할 때 FK를 채운다. 이름으로 맞추지 않는다. |
| 품목 | `item_name` | rich_text를 한 품목명으로 읽는다. 승인 요청에 필수. |
| 공급가액 | `supply_amount` | number, 원 단위 양의 정수. 누락은 NULL. 합계·세액은 아래 산식으로 계산한다. |
| 계산서 발행일 | `written_on` | date.start의 날짜 부분을 보존한다. 월합계 신규 초안은 사용자가 고른 공급월 말일을 제시한다. 기존 날짜는 보존한다. |
| 발행 요청 | `notion_requested` | checkbox 원값. 이전 업무 의도 표시용이며 ERP 요청·승인·발행 권한을 만들지 않는다. |
| 발행 상태 | `notion_status`, `status` | select 원값(빈 값·미요청·발행 중·발행 완료·실패)을 보존한다. 업무 상태 변환 우선순위는 5장. |
| 승인번호 | `nts_transaction_id` | rich_text. 공백 제거 후 값이 있으면 종결 증거로 취급한다. 내부 결재 ID와 별도다. |
| 발행 오류 | `issue_error` | rich_text. 식별정보를 지운 설명만 최대 2,000자. 기발행 건의 과거 오류도 정제해 가져오며 새 시도 시 이력에 보존한다. |
| 볼타 발행키 | `bolta_key` | rich_text의 issuanceKey. 접수 대조용 불투명 식별자. 키만 있는 건도 새 POST를 막는다. |
| 발행 참조번호 | `notion_reference`, `bolta_reference` | 원래 값과 현재 대조에 쓸 값을 구별한다. 기존 값은 그대로, 구형 발행 중 건의 빈 값은 **원래 노션 페이지 ID**로 복원한다(5장). |
| 계산서 업종 | `industry` | select 원값. 신규 입력은 공급자 업종 8개 중 선택. 적용할 업태·종목을 승인 화면에 표시한다. |
| 계산서 발행 | `notion_invoiced` | checkbox 원값. 체크와 승인번호가 충돌하면 5장 규칙 적용. 이후 화면의 발행 완료 표시는 ERP 상태에서 읽는다. |
| 메모 / 청구 월 | `memo` / `supply_month` | 메모를 보존하고 공급월은 원본의 해당 월 1일로 저장한다. |
| 합계 / 부가세 / 미수금 / 입금 상태 | 공식 대조 | 합계·부가세 차이는 1원도 경고한다. ERP 입금 원장이 없는 동안 미수금·입금 상태는 대조 보류로 표시한다. |
| 담당 | 이관 생략 | 사람 연결은 1C 이후로 미룬다. |
| 입금액 / 입금 기한 / 입금일 / 입금 내역 | 1C | 입금 단계에서 대응한다. |
| 계약 / 포함 방문 | 2A·2B | 계약·방문 단계에서 대응한다. |

- `id`는 ERP UUID, `source_id`는 정규화한 노션 페이지 UUID의 문자열(고유), `notion_edited_at`은 원본의 마지막 수정 시각이다. `site_id`는 선택 사항이다. 거래처 없는 현장이나 다른 거래처의 현장은 저장할 수 없다. 직원이 명시적으로 고르며 이관 시 거래처의 첫 현장을 임의 연결하지 않는다. 과거 기록은 거래처가 보관돼도 조회할 수 있다.
- 공급월(`supply_month`, DB는 해당 월 1일)은 직원이 선택한다. 월합계 작성일 `written_on`의 기본값은 **그 공급월의 말일**이다. 건별 거래는 실제 공급일 등 증빙에 맞게 수정한 뒤 요청한다. 날짜를 손으로 지정한 뒤 공급월을 고치면 작성일을 다시 확인한다. 말일 기본값은 심다의 월합계 입력 방식이며 개별 정기 용역에 같은 작성일이 법적으로 강제되는지는 확인 필요다. [국세청 발급시기·기한](https://www.nts.go.kr/nts/cm/cntnts/cntntsView.do?mi=2463&cntntsId=7789)
- 한 장에는 직원이 고른 `tax_type` 하나만 저장한다. 아래 표의 세액·합계는 DB bigint 정수 연산으로 만들고 API는 합계까지 JS 안전 정수 범위를 검사한다. 세액·합계의 수동 입력은 거절한다.

| 과세유형 | 공급가액 10,005원 예시 | 볼타 승인 본문 |
|---|---|---|
| 과세 세금계산서 `TAXABLE` | 세액 1,001원, 합계 11,006원. 세액은 `(supply_amount + 5) / 10` 정수 나눗셈. 현행 코드와 같은 **운영 선택**이다. | `taxType=TAXABLE`, `items[0].supplyCost=10005`, `items[0].tax=1001` |
| 면세 계산서 `TAX_FREE` | 세액은 NULL(해당 없음), 합계 10,005원. 화면·슬랙 모두 ‘면세 · 세액 없음’으로 표시한다. | `taxType=TAX_FREE`, `items[0].supplyCost=10005`, `items[0].tax=null`을 명시. 0원이나 생략으로 바꾸지 않는다. |

- **업종과 과세유형은 독립 선택이다.** 정기 식물관리·식물·화분 납품·정원·조경 설계·공간 컨설팅·디자인·교육·클래스·온라인 판매·소프트웨어의 업태/종목은 모두 `supplierForIndustry(industry)`를 따른다. 각 업종에서 두 과세유형을 고를 수 있다. 식물·화분 납품도 일괄 면세 처리하지 않는다. 다른 유형을 포함한 거래는 유형별 청구로 나눈다. 등록된 업종만 요청할 수 있고 업종이 비면 기존 기본 업종 ‘정기 식물관리’를 명시해 확인받는다. 실제 거래 분류는 사용자가 판단한다. 화면 안내는 **“과세·면세 구분은 세무사 확인 권장”** 한 줄이다. [공급자 매핑](../../server/erp/supplier.ts) · [조사 2.3·2.5장](PHASE1B-RESEARCH.md)

- **품목은 문서당 1~16줄이다.** 품목명과 줄 공급가액을 순서대로 `erp_bills.line_items` JSONB에 보관한다. 줄을 따로 조회·결재하지 않으므로 청구의 기존 행 잠금과 버전으로 전체 목록을 원자적으로 변경한다. `item_name`은 첫 줄 이름, `supply_amount`는 줄 공급가액 합이다. ERP는 줄별 원 단위 세액 합 `invoice_tax_amount`와 문서 합계 `invoice_total_amount`를 사용한다. 기존 단일 품목 생성 열은 호환을 위해 남긴다. 노션 품목의 쉼표·줄바꿈은 한 줄의 이름으로 보존하고 미상 자료에는 금액을 추정하지 않는다. 단가·수량은 NULL로 발행한다.
- `content_version`은 제목·금액·상대방·현장·공급월·작성일·품목·업종·과세유형 등 승인 대상 내용이 바뀔 때 증가한다. `issued_at`은 확인된 실제 발행 시각만 저장한다. 초안·결재 시점·발행 시점은 각각 다른 시각이다. `created_by`·생성 요청 키는 중복 등록 방지에 쓴다. **취소는 상태로 남긴다.** 계산서는 물리 삭제·일괄 보관으로 숨기지 않는다.

### erp_approvals — 공통 결재 원장

| 칸 | 용도 |
|---|---|
| `kind, bill_id` | 이번 종류는 `tax_invoice_issue`. 대상 청구에 실제 FK를 건다. 견적 발송·경비 도입 시 각 대상 FK와 ‘종류에 맞는 대상 하나’ CHECK를 확장한다. |
| `requested_by, assigned_to, requested_at` | 요청 직원, 지정 승인자(활성 owner), 요청 시각. 사용자 두 명인 현재 기본 승인자는 대표다. |
| `state, decided_by, decided_at, decision_reason` | pending(대기), approved(승인), rejected(반려), closed(철회·무효), consumed(발행에 사용). 승인 뒤 무효가 되어도 기존 결정자·시각·사유를 보존한다. |
| `target_version, snapshot, snapshot_total` | 요청 순간 청구의 `content_version`, 불변 JSON, 당시 합계. JSON에는 스키마 버전·청구/거래처/현장 ID·제목·공급월·작성일·과세유형·업종·세 금액(면세 세액 NULL)·발행 환경과 완성된 볼타 본문을 넣는다. 본문에는 공급자와 공급받는 자, 수신 이메일과 품목이 포함된다. |
| `request_key, closed_at, closed_reason` | 재전송한 요청 식별. 철회·내용 변경·마감 경과는 각각 다른 종료 사유로 기록한다. |
| 슬랙 통지 칸 | 승인자 DM의 워크스페이스·채널·메시지 시각과 승인 확인 DM 시각을 저장한다. 결재 원문과 분리해 송달 재시도가 결재나 발행을 다시 실행하지 않게 한다. |

`erp_bill_issue_attempts`는 **한 번의 외부 발행 시도**와 그 참조번호를 보존한다. 같은 청구가 반려·실패 후 재요청되더라도 예전 발행키·오류·사용한 승인·참조번호를 찾을 수 있다. ERP 발행은 결재 하나당 시도 1개, 기존 발행 이관은 승인 FK 없이 출처를 `notion`으로 남긴다. 청구에는 현재 시도의 참조·키·상태·오류를 표시하고, 저장소가 시도 행과 같은 트랜잭션에서 갱신한다. 운영·테스트 환경이 확인되지 않은 기존 시도는 조회도 보류한다.

## 2. 권한과 상태 흐름

청구는 **draft · requested · approved · issuing · issued · failed · cancelled** 일곱 상태를 쓴다. **review**는 이관 자료의 발행 여부를 가려야 할 때만 쓴다. 반려 사유는 결재 원장에 남고 청구는 수정 가능한 초안으로 돌아간다.

| 청구 전이 | 누가·어떻게 | 결재·활동 처리 |
|---|---|---|
| 신규 → draft → requested | 활성 owner·member, 웹/확인된 봇 등록 | 거래처 1개·현장 소속·공급월·작성일·품목·유형·금액을 검사한다. 사업자번호 체크섬·상호·대표명·계산서 이메일이 유효해야 한다. 계산서 이메일이 비어 있으면 **“거래처에 계산서 수신 이메일이 없습니다. 거래처 상세에서 이메일을 등록한 뒤 다시 요청해 주세요.”**를 표시한다. ERP 발송 경로의 입력 요건이다. |
| requested → approved | 지정된 활성 owner, 웹/슬랙 | pending 결재·대상·지정 승인자와 `expectedVersion = target_version = content_version`을 잠금 안에서 확인한다. 승인과 활동을 커밋한 뒤 같은 서버 요청에서 해당 청구만 즉시 발행 시도한다. |
| requested → draft (반려) | 지정된 활성 owner, 웹/슬랙, 사유 필수 | 결재 rejected와 결정자·시각·사유를 기록한다. 수정 후 재요청은 새 결재 ID를 쓴다. |
| requested → draft (철회) | 요청자 또는 owner, 웹 | 결재 closed, 사유 ‘요청 철회’. |
| requested/approved → draft | owner·member가 내용 수정, 거래처 발행정보 변경, 또는 선점 전 owner가 승인 철회 | 수정 시 버전 증가, 기존 결재 closed 및 무효 사유. 철회 시에도 결정 이력을 보존한다. 즉시 발행이 먼저 선점했으면 편집·철회를 409로 거절한다. |
| approved → issuing | 즉시 시도·09시 크론·대표 ‘지금 다시 시도’의 공통 함수 | approved 결재 1건을 consumed로 바꾸고 참조번호와 시도를 커밋한다. 발행 중에는 내용 고정. |
| issuing → issued / failed | 서버만 | 상세의 키·국세청 승인번호·발행 시각 검증 또는 확정 실패 증거 필요. 불명은 issuing 유지. |
| failed → draft / cancelled, draft → cancelled | 웹 owner·member | 미결 시도와 완료 증거가 없을 때만 허용. 재발행은 원인 확인 후 새 요청·승인부터. 취소 사유를 남긴다. |
| review → issued / issuing / failed / draft | owner, 웹 이관 예외 처리 | 원래 키·참조·볼타 기록으로 완료/추적 가능/거절/미접수를 판정하고 출처·사유를 기록한다. 증거가 부족하면 review 유지. |

**자기승인.** 박근수(member)의 요청은 owner가 승인한다. owner가 직접 요청한 건은 웹 재확인 화면 또는 슬랙 모달에서 요청자·수신처·작성일·과세유형·세 금액을 다시 읽고 사유를 입력해야 한다. ERP가 요청자와 실제 결정자 ID를 비교해 활동에 ‘자기승인’으로 남긴다. 최초 요청이나 봇의 일반 등록 버튼은 승인이 될 수 없다. 지정 owner가 비활성화되거나 권한을 잃으면 기존 요청을 닫고 활성 owner에게 재요청한다.

**승인 무효화.** 청구와 함께 발행에 쓰이는 거래처 상호·사업자번호·이메일·주소·업태/종목, 거래처·현장 소속/활성 상태도 버전 규칙을 따른다. 1A 저장소의 웹·봇·이관 쓰기 경로에서 영향받는 미선점 청구의 버전을 같은 트랜잭션에서 올린다. 초안도 포함하므로 수정 전 미리보기로 요청할 수 없다. 활성 결재가 있으면 닫고 청구를 초안으로 돌린다. 공급자 발행정보/매핑이나 환경을 바꾸는 배포도 전환 전 해당 미선점 요청을 무효화한다. 단순 메모는 제외한다. 잠금 순서는 직원 → 거래처·현장 → 청구 → 결재 → 시도이며 잠금 뒤 대상·버전을 재확인한다. 오래된 버튼은 409. 볼타에는 **승인되어 저장된 스냅숏 본문만** 보낸다.

**완료 문서의 금액 오류.** issued·cancelled는 종결이다. 완료 상세에 **“금액 오류를 새 청구로 다시 발행하지 마세요. 원본에 연결한 수정세금계산서로 정정합니다(다음 단계).”**를 표시한다. 원본 볼타 발행키·국세청 승인번호와 금액을 보존한다. 새 승인 요청 미리보기·저장 시 같은 거래처·공급월의 issued 건 중 공급가액 또는 합계가 같은 건을 찾아 번호·일자·일치 금액을 경고한다. 서로 다른 거래일 수도 있어 자동 병합/거절하지 않는다. 신규 일치 건이 생겼으면 경고를 갱신해 확인받고, 확인 내역은 결재 활동에 남긴다. [조사 3장](PHASE1B-RESEARCH.md)

## 3. API와 볼타 발행

### 웹·봇 경로

아래 웹 경로의 접두사는 `/api/erp`다. 기존 `workspace-routes`의 세션·`requireErp`, 대표 전용 `requireOwner`, JSON 쓰기, no-store, strict Zod 검사를 쓴다. 저장은 `ErpStore`/Drizzle 트랜잭션 단위다. 웹 권한·직원 활성 여부는 변경 직전에도 확인한다. [인증](../../server/erp/auth.ts) · [라우터](../../server/erp/workspace-routes.ts) · [저장·활동 기록](../../server/erp/store.ts)

| 경로 | 계약 |
|---|---|
| `GET /bills`, `GET /bills/:id` | 목록은 q(제목·번호·거래처), status, month(작성월), clientId, group(상태·작성월·거래처), sort, page. 상세는 거래처·현장·세 금액·업무 상태·요청/결정·발행 요약을 반환한다. 작성일 NULL은 ‘날짜 없음’ 묶음. |
| `GET /bills/:id/issue-status` | ERP에 마지막으로 확인된 접수 여부·국세청 승인번호 유무·발행 시각·정제된 오류·마지막 대조 시각. 일반 화면 GET에 외부 호출 부작용이 없다. |
| `POST /bills`, `PATCH /bills/:id` | 생성은 서버가 UUID·번호 부여. PATCH는 허용한 업무 칸, expectedVersion·expectedStatus만. 승인 대상이 바뀌면 2장 전이를 같이 수행한다. |
| `POST /bills/:id/request-approval`, `…/withdraw`, `…/reopen`, `…/cancel` | 요청·철회·확정 실패에서 초안 복귀·미발행 취소. 요청에는 예상 버전·요청 키 및 중복 경고 확인값(해당 시)이 필요하다. 서버가 검증한 내용으로 pending과 스냅숏을 저장한다. |
| `GET /bills/:id/approval-preview`, `GET /approvals`, `GET /approvals/:id` | 미리보기는 발행 내용·버전·중복 경고를, 승인함/결재 상세는 지정 owner에게 불변 요청 원문을 반환한다. 직원은 청구에서 요청·결과 요약을 본다. |
| `GET /bills/:id/issue-deadline` | 서버가 작성일로 볼타 마감일을 읽어 작성일·마감일·한국 날짜 기준 남은 일수를 반환한다. 승인함·청구 상세에서 사용하며 응답은 no-store. |
| `POST /approvals/:id/approve`, `…/reject` | 지정 owner 세션, expectedVersion, 결정에 필요한 사유. 승인 결과와 즉시 시도 후의 실제 청구 상태를 따로 반환한다. 반려 시 청구는 draft. |
| `POST /bills/:id/retry-now`, `…/reconcile`, `…/resolve-review` | owner. ‘지금 다시 시도’는 공통 함수로 approved면 선점·발행, issuing이면 대조만 한다. reconcile은 기존 시도에 GET만 수행한다. 이관 예외는 사유·증거를 검증한다. |
| `GET /activity?entity=bill&id=…`, `POST /activity/note` | 1A 채터를 확장한다. 결재 상세 활동은 승인함과 같은 권한이다. |
| `GET /bot/bills`, `GET /bot/bills/:id/issue-status` | Bearer 봇 인증·직원 확인 후 최소 필드 조회. |
| `GET /bot/bills/:id/approval-preview`, `POST /bot/bills`, `POST /bot/bills/:id/request-approval` | 안전한 요약·버전을 보고 등록을 확인한 직원의 초안·승인 요청을 저장한다. |
| `GET /bot/approvals/:id/interaction` | 클릭한 owner와 최초 DM 위치, 결재·청구 상태·버전을 ERP가 확인한다. 모달에 표시할 스냅숏 요약만 돌려준다. |
| `POST /bot/approvals/:id/approve`, `POST /bot/approvals/:id/reject` | 6장의 대화형 버튼/모달 전용. 봇 토큰, 이벤트 발신 직원, DM 식별자, expectedVersion, 결재 ID, 사유를 검증한다. 웹과 같은 결정 함수를 호출한다. 봇에는 직접 발행·재시도·대조·이관 예외 경로가 없다. |
| `GET /bot/approvals/notifications`, `POST /bot/approvals/:id/notification-delivery` | 99 서버의 통지 전용 조회·송달 기록. 지정 수신자·버전·DM에 쓸 최소 표시값과 통지 종류만 주고 통지 상태만 갱신한다. 모델의 도구 목록에는 노출하지 않는다. |

401 인증, 403 권한·연결, 400 입력, 409 불가능한 전이·버전 충돌, 415 JSON 형식, 503 마감 조회 장애·설정 누락을 구분한다. 생성·승인 요청은 직원별 requestKey UUID와 최초 입력 JSON으로 재전송을 식별한다. 같은 키·내용은 기존 결과, 키 재사용에 다른 내용은 409다. 같은 결재·버전·결정자·결정의 재전송은 저장 결과만 돌려준다. 웹·슬랙이 경합하면 먼저 커밋된 결정만 유효하다.

### 작성일·마감과 기한 경과

월합계 작성일을 기준으로 발급기한은 통상 다음 달 10일이며 토요일·공휴일은 다음 영업일이다. 국세청의 별도 연장도 있어 서버가 **`GET /v1/taxInvoiceIssueDueDates?date=YYYY-MM-DD`**를 필요한 시점마다 호출한다. 응답의 `date`가 요청한 작성일인지와 `issueDueDate`의 유효성을 확인한다. 서울 달력 날짜 차로 **D-3 / D-day / 기한 1일 경과**처럼 표기한다. 마감 당일은 허용한다. 응답을 캐시하거나 ‘작성일+10일’로 대신 계산하지 않는다. 이것은 발급 마감이며 국세청 전송기한과 다르다. [볼타 OpenAPI](https://docs.bolta.io/openapi.yaml) · [국세청 안내](https://www.nts.go.kr/nts/cm/cntnts/cntntsView.do?mi=2463&cntntsId=7789)

**기한이 지나면 ERP 정발행을 차단한다.** 볼타가 정발행에서도 기한을 검증해 경과한 요청에 400 INVALID_REQUEST를 반환하기 때문이다. ‘마감 경과 · 대표/세무사에게 지연 발급 절차를 확인하세요’와 작성일·마감일을 보여 주고 본래 날짜를 임의로 밀지 않는다. 기한 경과를 확인한 승인 클릭은 pending을 closed(마감 경과)로, 청구를 draft로 돌리고 사유를 남긴다. 화면 조회만으로 상태를 바꾸지 않는다. 마감 조회 실패는 ‘기한 확인 필요’로 표시한다. 초안·상세·반려는 이용 가능하다. 승인 전 조회 실패면 결재를 대기에 두고 POST를 보내지 않는다. 승인 후 선점 직전에 다시 조회해 장애면 approved 미선점으로 남기고 복구 경로가 이어받는다. 이 사이 기한이 지나면 결재 closed(마감 경과), 청구 draft와 활동을 함께 저장한다. **이미 발행 중인 건은 기한이 지나도 원래 접수 대조를 계속한다.** [조사 2.1·4장](PHASE1B-RESEARCH.md)

### 승인 직후·09시·지금 다시 시도

웹과 슬랙 모두 ERP가 결재와 승인을 먼저 커밋한다. 이어서 **같은 요청 처리 안에서** 청구 한 건의 공통 선점·발행 함수를 호출한다. 슬랙 소켓 이벤트의 ACK는 먼저 끝낸다. 외부 오류가 나도 내부 승인 커밋은 보존하고, 반환 시 ‘승인됨·미선점’, ‘발행 중’ 또는 확인된 실패/완료를 구별한다. 별도 영속 발행 큐는 만들지 않는다. 복구의 원본은 청구 상태·결재·이미 저장된 시도다.

매일 KST 09시(UTC `0 0 * * *`)에 **승인됨 미선점 건은 같은 함수로 발행하고 발행 중 건은 대조만** 한다. 대표 웹 ‘지금 다시 시도’도 같은 한 건 함수를 쓴다. failed는 원인 해소·새 승인 뒤에야 새 참조 발급이 가능하다. 웹/슬랙 승인·대표 재시도·크론 모두 같은 서버 발행 스위치를 통과한다. 끈 상태에서는 어느 진입점도 볼타 발행 POST를 보내지 않는다. 크론의 `GET|POST /api/erp/tax-invoices/sync`는 기존 CRON_SECRET Bearer 또는 x-erp-secret, 상수시간 비교, HEAD 405, no-store를 유지한다. [크론 설정](../../vercel.json) · [기존 동기화 인증](../../server/erp/routes.ts)

### 한 건의 선점·발행·대조

1. **대상 선택.** 즉시 시도·대표 버튼은 해당 청구 한 건, 크론은 회당 최대 20건. 크론은 오래 기다린 승인과 미대조 시도를 나누어 뽑고 남은 몫을 다른 쪽에 쓴다. 발행 중은 마지막 대조 시각 NULL 우선, 이후 시각·ID 순이다. 조회 시각을 갱신하고 실행 안에서 청구 ID를 중복 제거한다.
2. **선점 조건.** 승인 당시 환경, 청구 approved, 해당 결재 approved, 동일 대상과 `target_version = content_version`, 마감 이내, 국세청 번호/완료 증거/미결 시도 없음이 필요하다. 마감 조회는 잠금 밖에서 하고 잠금 안에서 조회에 사용한 버전·작성일·서울 기준일을 재검사한다. DB 조건부 갱신의 승자만 발행한다. 버전 불일치는 closed·초안 복귀를 커밋하고 발송을 중단한다. `snapshot.invoice`에는 `purpose=CLAIM`, 사용자가 확인한 `taxType`, 업종별 공급자, 공급받는 자와 수신 이메일, 작성일, 1~16줄 품목 각각의 공급가액·정수 세액 또는 명시적 null이 들어 있다. 단가·수량은 기존처럼 NULL이다. 영수·단가 입력은 후속이다. [기존 본문](../../server/erp/tax-invoice-sync.ts)

3. **POST 전에 커밋.** 기존 `newReference`의 `erp-<청구 UUID 하이픈 제거 앞 12자>-<밀리초 base36>` 형식을 쓴다. 같은 밀리초·시계 역행은 이전 값+1 이상, 영구 고유 제약 충돌 시 외부 호출 전에 새 후보를 만든다. 시도 행·시작 시각·참조·결재 소비·청구 발행 중·활동을 한 트랜잭션에 쓴다. 커밋 실패면 발송 0회. **선점한 실행만** 커밋 성공 확인 후 같은 참조·현재 시도인지 재확인하고 저장된 `snapshot.invoice`만으로 POST 한 번. 저장 뒤 프로세스가 죽으면 다른 실행은 같은 청구를 대조만 한다. 오래 멈춘 실행은 재개 후 POST하지 않는다(시작 시각과 실행 유효시간을 확인, 유효시간은 30분보다 짧게).
4. **접수와 완료.** 서버의 `BoltaClient.issueTaxInvoice`가 `POST /v1/taxInvoices/issue`에 `Bolta-Client-Reference-Id`를 보낸다. issuanceKey는 발행 중에 저장한다. `getIssueStatus(reference)` → `getTaxInvoice(key)` 순서로 대조해 상세 키 일치, 공백 아닌 `ntsTransactionId`, 파싱 가능한 `issuedAt`을 모두 확인한 뒤 발행 완료로 바꾼다. 응답 참조번호가 다르거나 저장된 키와 다른 키가 오면 확인 대상으로 표시하고 자동 완료·재발행을 막는다. 모든 쓰기는 청구 ID·현재 issuing·참조·예상 키(없음 포함)·종결 증거 없음을 조건으로 하고 시도 행과 함께 커밋한다. 오래된 실패 응답이 나중 성공을 덮지 않는다. [현행 처리 규칙](../../server/erp/tax-invoice-sync.ts) · [볼타 HTTP 계약](../../server/bolta-client.ts)

| 상황 | ERP 처리와 다음 동작 |
|---|---|
| 타임아웃(기본 15초)·DNS·응답 해석 불가·408·429·5xx, 성공 응답이나 키 누락, POST 뒤 DB 기록 실패 | 접수 여부 불명. 발행 중·동일 참조를 유지하고 다음 대조에서 키를 복구한다. 새 POST 금지. |
| 중복/이미 사용한 참조, 같은 시도의 경쟁 응답 | 발행 중 유지, 원래 참조로 대조. 다른 청구의 참조나 키를 가져오지 않는다. |
| POST의 400 INVALID_REQUEST | 볼타 정발행은 같은 참조 재사용·입력 오류·마감 경과에 같은 코드를 줄 수 있다. 같은 참조로 상태부터 조회한다. 키가 있으면 상세, 불명/응답 누락이면 발행 중, 명백한 미접수는 아래 유예 규칙으로 확인한다. |
| 포인트 부족 징후(402 또는 409의 POINT/BALANCE/INSUFFICIENT) | 충전을 안내하고 **발행 중을 유지한 채 같은 참조로 상태 조회**. 키/접수 있으면 기존 건 대조, 조회 장애·반복 포인트 오류면 그대로 대기. 키도 없고 30분 유예 후 미접수가 확인될 때만 failed로 닫는다. 충전·새 승인 후에만 새 참조를 연다. 발행 API가 실제 반환하는 포인트 부족 코드는 확인 필요. |
| 그 밖의 확정 거절/실패 | 발행 입력 거절이 분명하거나 참조 상태가 명시적 종결 실패이면 정제된 원인과 함께 failed. 상태 응답의 선택적 status/failure와 기존 종결 메시지 판별을 유지한다. 포인트·중복·불확실 오류는 위 규칙 우선. |
| **참조 상태 조회**가 404 또는 400(NOT_FOUND·INVALID_REQUEST·HTTP_400) | 키 있으면 상세로, 키 없고 30분 미만이면 발행 중. 키·접수 기록 모두 없고 **30분 이상** 명백히 미접수이면 실패. 신규는 영속 `started_at`, 구형은 원본 마지막 수정과 이관 시각 중 늦은 쪽부터 유예한다. 대조 호출·메모의 수정 시각으로 타이머를 다시 시작하지 않는다. |
| **발행키 상세 조회**가 400/404·일시 장애 또는 승인번호·유효 시각 누락 | 미완료로 유지한다. 30분 미접수 규칙을 여기에 적용하지 않는다. 상세 조회의 포인트 부족도 미접수 증거가 될 수 없다. 저장된 키를 보존해 대조한다. 예상 밖 조회 오류는 정제된 운영 오류로 보고하고 기존 상태를 보존한다. |
| 실패 후 재요청 | 원인 해결 → 이전 시도 종결 확인(미접수였다면 기존 참조 최종 재대조) → 초안·새 승인 → 새 참조. 이전 키·오류는 시도 이력에 남긴다. 불확실하거나 이관 완료 표시가 남아 있으면 대표가 증거를 확인할 때까지 차단한다. |

결과 집계에서 기존 `issued`는 **이번에 키를 받아 접수**한 건수, `completed`는 **국세청 번호까지 확인**한 건수다. failed/skipped와 환경도 구분한다. 장기 미결·20건 초과 잔여는 승인함에서 보여 주고 인증 작업을 이어 실행할 수 있게 한다. 볼타 **API 인증키**는 서버의 `BOLTA_API_KEY`로만 읽는다. 발행키는 건별 대조 식별자다. 양쪽 모두 봇·프런트 번들·일반 로그에 내보내지 않는다.

## 4. 화면 (폰 우선, PC 지원)

| 화면 | 1A에서 이어 쓰는 것 | 1B에서 구현할 것 |
|---|---|---|
| 런처 `/erp` | `AppIcon.tsx`의 `appIcons.billing`에 이미 ‘청구·세금계산서’ 도안·색이 있고 `WorkspaceShell.apps`에 폰 이름 ‘청구’가 있다. | 같은 항목에 `/erp/bills`를 연결하고 ‘1B 예정’을 해제한다. 청구 앱 메뉴는 ‘청구’와 대표용 ‘승인함’. 중복 아이콘 없이 앱 검색에서도 열린다. |
| 목록 `/erp/bills` | `ErpList`·`FacetSearch`의 검색 칩, 정렬, 페이지 이동, URL로 필터 복원, PC 표·폰 카드, 빈/로딩/재시도 화면. | 상태·작성월·거래처 필터 및 같은 기준 묶기. 번호·거래처·작성일·합계·상태 표시. ‘미발행’에는 아직 보내지 않았거나 실패가 확정된 건만 표시한다. 발행 중·확인 필요·취소는 각각 별도 필터. 거래처 상세의 ‘청구’ 연결 버튼에 실제 건수와 거래처 필터 링크 제공. |
| 초안·상세 `/erp/bills/new`, `/erp/bills/:id` | `ErpForm`의 보기/편집, 필드 오류·이탈 확인, `RecordPage`의 경로·앞뒤 이동·`SmartButton`·`Chatter`. | 거래처 선택 후 소속 현장·공급월·작성일·과세유형 선택. ‘세무사 확인 권장’, 과세/면세 문서명, 세액/해당 없음, 마감일·D-n, 유사한 완료 건 링크를 표시한다. 기본/계산서/내부 승인/볼타 결과 묶음, 청구↔거래처·현장 이동. 청구 상태 막대는 읽기 전용 진행 표시다. 기존 `StatusBar`는 거래처 상태를 눌러 바꾸므로 그대로 연결하지 않는다. 가능한 전이만 이름이 있는 버튼으로 제공한다. |
| 승인함 `/erp/approvals`, `/erp/approvals/:id` | `ErpShell`, 목록과 상세 레이아웃, ERP 세션·오류 처리. | 대표에게 대기 건수와 요청순 목록, 거래처·요청자·과세유형·작성일·세 금액·품목·공급자/수신처와 D-n을 표시한다. 요청본 버전이 최신일 때 ‘승인하고 발행’/‘반려’ 버튼을 연다. 자기승인·반려는 사유 입력, 변경 발생 시 다시 요청 안내. 처리 후 결정자·시각과 즉시 시도의 실제 결과를 보여 준다. |

폰은 첫 화면에 거래처·합계·상태와 지금 할 수 있는 행동을 한 열로 둔다. 승인 버튼 바로 위에서 수신처·품목·세액을 읽을 수 있게 하고 제어는 44px 이상, 키보드 포커스·라벨을 제공한다. PC에서는 활동을 옆, 폰에서는 상세 아래에 둔다. 활동에는 요청·승인·무효·발행키 접수·완료·실패·반려·취소와 정제된 사유가 시각순으로 남는다. 화면을 다시 열 때 ERP의 최신 결과를 읽고 미선점 approved에는 대표용 ‘지금 다시 시도’, issuing에는 ‘지금 다시 시도(상태 대조만)’을 표시한다. 완료 상세에서는 원본 키를 서버에 유지하고 정정 안내를 표시한다. [런처](../../client/src/erp/WorkspaceShell.tsx) · [아이콘](../../client/src/erp/AppIcon.tsx) · [목록](../../client/src/erp/ErpList.tsx) · [상세](../../client/src/erp/RecordPage.tsx) · [공통 화면](../../client/src/erp/components.tsx)

`fields.ts`·`ErpApp.tsx`의 종류/라우팅과 조회 키를 확장한다. 승인/변경 후 청구 목록·상세·승인함·거래처 건수·활동을 함께 무효화한다. 재로그인 후 원래 직원만 작업을 재개한다. 역할이 내려가면 결재 원문 캐시를 비우고 승인함을 닫는다. 상태별 묶음은 같은 목록의 조회 방식이며 상태 변경에는 항상 서버의 전이 규칙이 적용된다.

## 5. 노션 이관·전환·복구

**먼저 읽고 비교한 뒤, 발행 주체를 한 번만 전환한다.** `script/notion-import.ts`에 청구 전용 선택을 추가해 거래처·채널 재이관과 독립 실행한다. `readSource`의 전 페이지 순회·중복 커서 방어·보관/휴지통 제외, `planImport`의 생성/수정/동일/보호, 원본 ID upsert, 행 잠금 뒤 감사 기록 판정, 같은 트랜잭션의 `import` 기록을 재사용한다. 청구 변환에는 boolean·relation·date·unique_id·formula·마지막 수정 시각을 추가한다. 현행 크론의 ‘요청된 20건’ 필터로 이관하면 과거 발행이 누락된다. [CLI](../../script/notion-import.ts) · [변환·이관 계획](../../server/erp/notion-import.ts) · [쓰기 보호](../../server/erp/notion-import-store.ts)

### 원본 → ERP 상태 (위에서부터 적용)

| 원본 증거 | 이관 결과 | 새 발행 차단 |
|---|---|---|
| 공백 아닌 승인번호 있음 | 다른 체크·상태보다 우선해 **발행 완료**. 원래 번호와 키·참조를 보존. 실제 시각 미상이면 NULL. 내부 승인을 소급 생성하지 않는다. | 번호 고유 제약, 종결 상태와 모든 선점 쿼리의 `nts_transaction_id IS NULL` 검사. 같은 승인번호가 두 페이지에 있으면 전체 반영 전 충돌 해결. |
| 승인번호 없음 + ‘발행 완료’ 또는 ‘계산서 발행’ 체크 | **확인 필요**. 어긋난 원본 증거를 보존한다. 대표가 기존 키/참조·볼타 기록에서 확인한다. | 자동 실패·초안 전환 금지. 대조 조회만 허용. 증빙 없는 완료를 만들지 않는다. |
| ‘발행 중’, 또는 키/참조가 있음(미요청·실패 표시와 충돌 포함) | 근거가 일치하고 환경 확인 시 **발행 중**으로 읽기 전용 대조를 이어간다. 기존 실패 표시 등 서로 어긋나는 근거·환경 미상은 **확인 필요**. 키 유무·원래 환경·참조를 시도 이력에 보존한다. | 새 참조 생성 금지. 빈 참조의 구형 발행 중은 기존 코드의 `erp-` + **노션 페이지 UUID 전체(하이픈 제거)**로 조회한다. ERP UUID로 대체하면 접수된 건을 놓친다. |
| 증거 없는 ‘실패’ | **실패**, 원본 오류 표시. 실패 원인을 확인한 뒤 새 승인부터 진행한다. | 체크가 켜져 있어도 발행 후보에서 제외. |
| 빈 상태·미요청, 발행 증거 없음 | **초안**. ‘발행 요청=true’는 ‘이관 전 발행 요청됨’으로 표시해 직원이 검토 후 ERP에서 요청한다. | 승인자·스냅숏 없는 승격 금지. |
| 불명 선택지·해석할 수 없는 관계·자료형 | 원본 식별자와 이상 사유를 대표에게 제시한다. 새 업무는 잠근다. 기발행 증거가 있으면 그 종결 표시는 유지한다. | 미지 속성·잘린 관계·변환 오류는 조용히 버리지 않는다. 매핑을 확정하거나 자료를 보정해 재실행한다. |

원본 relation이 완전하게 읽혔지만 0/여러 개이거나 연결 대상이 없으면 원래 ID 목록을 남기고 `client_id=NULL`로 가져올 수 있다. 과거 종결·미결 발행 건의 상태는 위 표를 따른다. 미발송 건은 청구 상세에서 거래처를 확정하기 전까지 승인 요청을 막는다. 누락된 발행 시각·금액·거래처는 숫자 0이나 임의 값으로 채우지 않는다. 확인 필요 건에서 명백한 미발행을 수동 판정할 때는 원본 체크를 덮어쓰지 않고 대표·시각·증빙 사유를 따로 남긴다. 식별자 없는 모순 건의 증빙 양식, 과거 test/live 구분은 운영 확인 필요다.

ERP에서 편집·결재·검토하지 않은 review 건은 정정한 노션 원본에 발행 증거가 없으면 초안 또는 실패로 다시 이관한다. 이때 기존 노션 시도는 원래 참조·키를 보존하고 `withdrawn`(원본 정정)으로 종료한다.

과세유형·공급월은 노션 14개 칸에 없다. 과거 발행 본문/기록으로 TAXABLE 또는 TAX_FREE가 확인된 건만 유형을 채운다. 미확인 이관 건은 유형·세액·합계 미상, 공급가액은 원본대로 표시하고, 미발송 초안은 직원이 유형을 정해야 승인 요청할 수 있다. 공급월은 확인 가능한 원본 증빙으로 채우고 일괄 추정하지 않는다. 확인 전에도 기발행 건의 승인번호·원본 키·종결 효력은 유지한다.

### 실행 순서

1. **미리보기.** 청구 전용 `--dry-run`으로 모든 활성 페이지와 원본 칸·타입을 읽는다. 14개 밖의 칸, 충돌한 승인번호·키·참조·청구번호, 미연결 거래처, 월/상태별 공급가액·미상 건수를 집계한다. repeatable read·read only로 생성/수정/동일/보호/오류 건수를 비교한다. 로그에는 원문 대신 페이지 ID·칸·사유만 남긴다.
2. **동결 이관.** ERP 즉시 발행·크론·재시도 스위치 off, ERP 업무 쓰기 잠금. 노션 편집과 구 크론 예약/수동 발행 경로를 정지하고 진행 중 호출이 끝난 것을 확인한다. 이전 배포 URL·웹훅도 차단한다. 이 상태에서 최종 원본을 다시 읽어 advisory lock·행 잠금 아래 upsert하고 치명적 오류면 전체 롤백한다. 마지막 이관 이후 ERP 편집·결정·시도한 행은 보호한다. 원본 ID/승인번호 집합, 월·유형·상태별 건수/금액(미상 별도), 키·참조·미결 건을 대사하고 대표가 표본과 예외 처리 계획을 확인한다.
   최종 이관 전에 Vercel의 운영 배포에서 `ERP_TAX_ISSUE_MODE=off`를 확인한다. 로컬 이관 스크립트는 운영 스위치를 볼 수 없다.
3. **전환.** 발행 주체 설정은 notion·off·erp 중 하나다. 마지막 대사 후 노션을 읽기 전용으로 보관하고 ERP 쓰기·승인 즉시 발행과 09시 복구 경로를 연다. 구 크론 발행 0건, ERP 첫 실제 승인 1건의 참조·국세청 번호·확인 시각, 재실행 시 추가 POST 0건을 확인한다. 구 청구 봇 조회는 닫고 7장 ④에서 ERP 조회를 연다.

**되돌리기.** ERP의 즉시 발행·크론·수동 재시도와 쓰기를 모두 동결하고 이미 선점한 호출의 종료를 확인한다. ERP 전용 청구와 모든 시도·키·승인번호를 원장·볼타에서 대조한다. 완료·접수 불명 건을 구 후보에서 제외할 수 있을 때만 노션 복귀를 검토한다. 구 크론에 승인이 없으므로 복귀 후에도 새 발송 후보를 대표가 명시 승인하고 범위를 제한할 수 있을 때만 발행을 재개한다. 두 원본의 증거가 맞지 않으면 모두 off. 새 초안·결재·시도 이력은 보존한다.

## 6. 슬랙 봇

- `find_bills`는 ERP 저장소의 청구 조회를 `GET /api/erp/bot/bills`로 호출한다. 입력은 거래처명 부분일치(1~100자), `from/to`(작성일, 양 끝 포함), `limit`(기본 20, 최대 50)과 상태다. SQL에서 먼저 필터 후 작성일 내림차순(NULL 마지막)·ID 순, limit+1로 ‘추가결과’를 계산한다. 결과는 청구 번호·거래처명 배열·품목·공급가액·작성일·과세유형·세액·합계·발행 상태·‘승인번호 있음’과 현재 ERP 업무 상태다. 미상 거래처/금액은 NULL이다. 국세청 승인번호 원문·업무 스냅숏·볼타 키는 응답에서 뺀다.
- 구 도구의 ‘미요청’은 발행 전인 초안·승인 요청·승인됨의 **발행 상태**로 투영하고 ‘발행 중’·‘발행 완료’·‘실패’는 그대로 대응한다. 별도의 `workflowStatus`로 7개 청구 상태와 이관 review를 조회한다. 반려 건은 draft와 최근 결재 결과 rejected로 구분한다. ‘미발행’(`unissued=true`)은 draft/requested/approved/failed 중 미확정 시도가 없는 건이다. issuing은 ‘발행 중’, review는 ‘발행 여부 확인 필요’로 별도 조회한다. 입금 여부·미수 잔액은 1C에서 다룬다.
- 도구 권한은 `ceo`·`payments`·`invoices`의 청구 읽기를 허용하고 세 역할에 `create_bill_draft`, `request_bill_approval`을 제안한다. `clients`는 기존 담당 범위와 청구 앱 안내를 유지한다. 직원 ID는 Slack 이벤트에서 가져온다. 등록된 직원의 DM과 지정 비공개 업무 채널에서 청구 도구를 노출하고 ERP는 토큰·연결·활성·잠금 상태를 확인한다. 읽기의 직원 식별은 봇이 붙이는 전용 헤더, 쓰기는 기존 `slackUserId` 계약을 쓴다. 모델 입력으로 직원·승인자 권한을 선택할 수 없다.
- 11-30 사용자 결정에 따라 세금계산서 담당(`invoices`)으로 지정한 채널은 공개여도 허용한다. 공개 채널에 표시된 청구 내용은 워크스페이스 구성원에게 보일 수 있다.
- 초안과 승인 **요청**은 기존 `confirmations.ts`의 plain_text 미리보기, 요청자·채널 일치, 10분 안 ‘등록/취소’, 재시작 만료 방식을 쓴다. 이번 ERP 조회 결과의 UUID·버전만 사용한다. 등록 전 거래처·품목·작성일·과세유형·세 금액·수신처 요약 및 중복 경고를 보여 주고 버전이 바뀌면 새 제안을 받는다. 등록 시 ERP가 연결을 재검사하고 `via: slack`을 남긴다. 요청 키로 중복 저장을 막는다.

### 승인자 DM과 결정 버튼

1. **수신자는 지정 owner의 DM을 추천한다.** 웹/봇 어느 쪽에서 요청해도 결재 커밋 뒤 99 서버 봇이 통지 API에서 미송달 건을 읽는다(실행 중 짧은 간격 및 재시작 시 재조회). ERP의 지정 승인자에 연결된 Slack ID로 DM을 열고 요청자·청구 번호·거래처/수신처·공급월·작성일·품목·유형·공급가액/세액/합계, ERP 링크와 **[승인] [반려]**를 게시한다. ‘승인하면 즉시 발행을 시도합니다’를 명시한다. 민감한 식별번호·발행키는 제외한다. 연결 없음·DM 실패 시 웹 승인함에 요청과 통지 상태를 남긴다.
2. **결재와 메시지를 연결한다.** 결재 ID·서버가 읽은 target_version·지정 수신자·team/channel/message ts를 함께 사용한다. 재시작에도 이 연결을 복구해야 하므로 일반 등록 제안의 10분 메모리 맵으로 결재를 관리하지 않는다. 최초 DM은 버튼 없이 게시하고 ERP에 메시지 위치를 기록한 뒤 버튼을 붙인다. 송달 응답 누락으로 생긴 다른 메시지는 승인 권한을 갖지 않는다. 결정 버튼은 LLM 도구에 등록하지 않는다.
3. **클릭과 모달.** 소켓 모드 `block_actions`를 즉시 ACK한다. 일반 승인은 ERP approve를 호출한다. 반려와 자기승인은 클릭의 단명 `trigger_id`로 `views.open`을 호출한다. 우선 ‘확인 중’만 보이고, ERP interaction 조회로 연결된 owner·원 DM·pending·버전을 확인한 뒤 같은 모달에 사유 입력을 연다. 거절·내용 변경 시 제출 버튼을 없애고 원 DM도 실제 상태로 갱신한다. 자기승인 모달에는 불변 스냅숏 요약을 다시 표시하고 ‘내용 확인 후 자기승인’으로 제출한다. `view_submission`에서도 발신자·원래 DM·결재 ID·버전의 연결을 다시 검사한다. 빈 사유는 필드 오류로 남기고 모달 취소·만료 시엔 결정하지 않는다.
4. **서버가 결정한다.** 모델 입력을 버리고 Slack 이벤트의 사용자 ID만 전달한다. ERP는 봇 Bearer 토큰, Slack 사용자↔활성·잠금 해제 owner의 연결을 확인하고, 결정 트랜잭션 안에서 해당 결재 pending, 지정 승인자, 원래 DM 위치, 대상 청구 requested, 요청/메시지/청구 버전 일치를 재확인한다. 타인·다른 워크스페이스의 클릭은 403. 내용 변경은 409와 함께 원 DM을 **‘내용 변경됨’**으로 갱신하고 버튼을 제거한다. 이미 철회·반려·승인된 건은 실제 결정을 표시한다. ERP 응답을 받지 못한 경우 ‘결과 확인 중’으로 두고 결재를 다시 조회한다. 중복 클릭·재전송에서는 승인·발행이 추가로 일어나지 않는다.
5. **결과 전달.** `chat.update`로 버튼을 없애고 승인/반려와 ERP 링크를 표시한다. 매 승인마다 실제 승인자에게 별도 확인 DM을 보내고 직원·시각·경로·세 금액·실제 발행 상태를 기재한다. 발송 재시도는 결정/발행과 별개다. 웹 결정/내용 변경·통지 실패도 봇의 다음 통지 조회에서 원 DM에 반영한다. 상세는 ERP에서 최신 상태를 읽는다.

**매니페스트.** 현행 Socket Mode·Interactivity 설정을 유지한다. DM 열기는 기존 `im:write`, 메시지 게시·수정은 기존 `chat:write`로 처리하고 `views.open`은 별도 OAuth scope가 없다. `block_actions`와 `view_submission`은 interactivity 핸들러로 처리하며 새로운 Event Subscriptions 항목은 필요 없다. 운영 매니페스트가 저장소와 같은지는 배포 전 확인한다. [매니페스트](slack-app-manifest.yml) · [Slack DM 열기](https://docs.slack.dev/reference/methods/conversations.open/) · [Slack 모달 열기](https://docs.slack.dev/reference/methods/views.open/)

- `erp-tools.ts`의 노션 조회/관계 이름 캐시와 `bot.ts` 시작 시 `NOTION_TOKEN` 필수 조건을 제거하고, ERP 주소·봇 토큰으로 미연결 오류를 구별한다. `roles.ts`의 1B 예정 안내와 `assistant.ts`의 노션 체크 안내를 새 흐름에 맞춘다. 99 서버 재시작·프롬프트·조회 결과까지 인수 테스트한다. [도구](../../server/slack/erp-tools.ts) · [채널 역할](../../server/slack/roles.ts) · [확인 버튼](../../server/slack/confirmations.ts) · [봇 시작](../../server/slack/bot.ts)

## 7. 작업 묶음·테스트·완료 조건

아래 묶음은 앞 단계와 호환되게 순서대로 배포한다. 각 단계에 독립적으로 확인할 결과와 중단 지점이 있다. 실데이터 반영과 발행 전환은 9장 절차를 따른다.

| 묶음 | 배포 단위 | 해당 배포의 통과 조건 |
|---|---|---|
| ① 표·이관·조회 (ERP 발행 off) | 추가형 DDL, 청구 전용 미리보기·동결 이관 기능, 읽기 API. 운영 최종 이관은 ③ 동결 시점에 실행한다. | 14칸 대응, 익명 권한 0, 재실행 동일, 기존 완료·미결 보호를 검증. 구 서비스는 기존 원본을 쓴다. |
| ② 청구 앱·승인함·즉시 발행 | 과세·면세 초안, 버전/스냅숏, 마감일, 웹 결정·공통 선점/발행 함수를 함께 배포한다. 운영 발행 스위치 off, 가짜 볼타로 전 과정 검증. | 폰에서 요청·승인 직후 가짜 POST 1회, 반려 후 draft, 자기승인 사유, 중단 후 크론/대표 버튼 복구. 운영 POST 0회. |
| ③ 볼타 발행 전환 | 구 노션 크론·수동 경로 정지 → 동결 이관·검증 → ERP 즉시 발행·09시 복구 활성화. | 운영 인수 때 ERP 승인·참조·상세·국세청 번호가 일치하는 한 건, 노션 중복 발행 0회, 구 참조로 미결 복구. ④ 전까지 구 봇의 청구 답변은 중단한다. |
| ④ 슬랙 조회·초안·승인 요청·승인 버튼 | `find_bills` 전환, 초안 등록, 승인 요청, owner DM·버튼·사유 모달, 결정별 확인 DM·감사. | 노션 토큰 없이 구동. 웹과 봇 필터 결과 일치, member 결정 차단, 자기승인/반려 모달, 내용 변경 메시지, 웹/슬랙 경합 때 결정·발행 각 1회. |

**구현 때 실행할 테스트**

| 영역 | 대표 사례와 기대 결과 |
|---|---|
| 원본·이관 | 27개 칸, 빈 값·청구 번호 형식·추가/잘린 속성·커서 실패. 활성 0행과 읽기 실패 구분. 동일/동시 이관, 기발행 번호/키·미결 참조 보존, 중복 번호 롤백, 유형/공급월 미상의 이력 보존, review는 이관 전용. |
| 세액·날짜·수신처 | 같은 업종에서 10,005원 과세(1,001/11,006)·면세(null/10,005), 혼합 유형과 수동 세액·0/소수·범위 오류 거절. 누락된 수신 이메일 거절 문구. 공급월 말일·윤년·12월, 실제 작성일 변경, 마감 휴일/국세청 연장/D-day/초과·응답 실패·자정 경과를 가짜 응답으로 검증. 지난 날짜의 미결 대조는 계속. |
| 금액 정정·스냅숏 | 같은 거래처/공급월/금액 완료 건 경고, 다른 월·다른 거래처 제외, 새 일치 건이 생기면 재확인. 완료 건 편집·재발행 차단 및 원본 bolta_key 유지. 마스터 이메일·금액·유형·공급월 수정에 버전 증가·결재 closed. DB에서 스냅숏 변경 거절. 전송한 JSON은 저장본과 동일. |
| 상태·권한·경합 | 요청/승인/철회/반려/무효/소비 전이와 직원·강등된 owner 403. 자기승인 사유 누락, 저장 후 수정/재요청, 웹과 슬랙 동시 결정, 승인 직후와 09시·대표 버튼 경쟁에도 1회 POST. 승인 커밋 전 중단은 발행 0회, 커밋 직후 미선점 중단은 다음 시도가 선점. |
| 볼타·복구 | 기존 fake fetch/시계 재사용. 참조 커밋 전 중단은 POST 0회, 선점 후 중단은 같은 참조로 GET, 접수 후 키 저장 실패는 키 복구. 400 중복, 402/409 → 접수/미접수/조회 실패, 29:59/30:00 유예, 타임아웃·429·5xx·상세 400/404, 응답 키 불일치, 승인번호/시각 누락·오래된 응답, 20건 초과, 발행 off에서 모든 발행 진입점 POST 0회. |
| 슬랙·보안·복구 | 360px/PC, 등록 10분 만료와 재시작, 결재 DM 복구, 타인/다른 워크스페이스·메시지·모달 재전송, 내용 변경 뒤 409와 버튼 제거, 자기승인 표시·확인 DM 재송달. HTTP 400/401/403/409/415·크론 HEAD 405, 키 노출 없음, 폐기한 봇 토큰 거부와 웹 경로 정상, ERP 선점 직후 전환 롤백 모의. DB 통합은 운영과 분리한 테스트 DB에서 검증. |

타입 검사 `npx tsc --noEmit`, ERP·슬랙 `node:test` 묶음, `npm run build`, 봇 빌드 및 ERP 지연 로딩 확인을 포함한다. **완료 증거**는 전환 뒤 승인된 실제 한 건의 요청자·결정자·승인 금액·참조·볼타 상세/국세청 번호와 ERP ‘발행 완료’가 일치하고 같은 청구가 재실행에도 한 번만 발행되는 것이다. 승인 버튼 응답이나 볼타 접수만으로는 완료 처리하지 않는다.

## 8. 보안·법·감사

전자문서 및 전자거래 기본법 제7조 제1항은 자동화된 전자적 수단이 송신한 의사표시도 작성자가 송신한 것으로 보는 경우를 정한다. **외부 발송 전 사람 승인**은 이를 고려한 심다 운영 원칙이다. 법조문이 직접 사내 결재 형식을 지정한다고 해석하지 않는다. 승인 대상은 누가, 어느 거래처의 어떤 금액을, 어느 이메일로 보내는지까지 포함한다. [국가법령정보센터 제7조](https://www.law.go.kr/LSW/lsLawLinkInfo.do?chrClsCd=010202&lsJoLnkSeq=900618892)

- 요청·결정·무효·취소·선점·접수·대조 결과·실패·복구를 `erp_activity`에 기록한다. `shared/erp-options.ts`에 bill/approval과 한국어 행동 라벨을 추가한다. 활동과 업무 변경의 커밋 경계는 같고, 결정자는 세션/연결 직원에서만, 시스템은 staff_id NULL이다. 읽기 도구 이용은 직원·시각·도구명·결과 건수만 별도 활동으로 집계한다. 금액 차이·상태·결재 ID는 남기되 스냅숏 전체·사업자번호·이메일·키는 일반 활동 diff에 넣지 않는다. 실패 설명도 볼타 식별정보 마스킹 후 계좌번호·비밀번호 검사를 통과한 설명만 허용한다.
- 승인 요청·내용·금액·버전은 서버가 생성하고 9장 트리거가 제출본 변경을 막는다. 승인과 선점은 DB에 저장된 결재/청구 버전을 잠금 안에서 대조하며 POST는 오직 그 결재의 `snapshot.invoice`를 읽는다. 업무 API에서 스냅숏·계산 금액·승인자·발행 결과를 덮어쓸 수 없다.
- **봇 토큰 유출 위험.** ERP는 99 서버가 전달하는 Slack 사용자 식별자를 신뢰한다. 결재 경로가 열린 뒤 `ERP_BOT_TOKEN`이 유출되면 지정 owner를 사칭한 승인과 그에 따른 실제 발행이 가능해질 수 있다. 등록된 DM 위치·버전·직원 재검증은 범위를 줄인다. 승인 때마다 원 메시지 갱신과 별도로 **승인자에게 확인 DM**을 보내고, ERP 활동에 `via: slack`, 실제 연결 직원 ID·결재 ID·버전·시각·자기승인 여부·사유를 남긴다. 확인 DM은 이상 승인을 발견하는 수단이다. 송달 실패 때도 결정 기록을 보존하고 다시 통지한다.
- **유출 시 교체 순서.** 봇의 결재 경로와 ERP 발행 스위치를 즉시 닫고 구 ERP 봇 토큰을 폐기한다. 마지막 정상 시각 이후 결재·자기승인·발행 시도를 원장/승인자와 대조한다. 미선점 의심 건은 철회하고 미결은 기존 참조로 조회, 이미 발행된 건은 원본 키를 보존해 정정 절차로 보낸다. 새 토큰을 ERP 서버와 99 서버의 비밀 설정에만 배포하고 봇을 재시작한다. 구 토큰 401, 새 토큰의 연결 직원 조회·DM 통지·정상 권한을 검증한 뒤 재개한다. Slack 자체 bot/app 자격증명도 노출된 경우 Slack에서 해당 토큰을 별도 폐기·재발급한다. 값과 요청 본문은 로그에 남기지 않는다.

- `erp-validation.ts`의 `containsAccountNumber`, `containsPasswordAssignment`, `safeNote`를 제목·품목·사유·메모·이관 오류·슬랙 제안에 적용한다. 계좌번호 칸·통장 원본·주민번호 수집 없음. 사업자번호/국세청 승인번호 등 업무 식별자는 목적별 구조화 칸에서 공급자 응답/전용 검사로만 받는다. 자유문자 예외를 열지 않는다. [입력 검사](../../shared/erp-validation.ts)
- `simda_app` 서버 역할로만 접근한다. 은행/장터 DB·서비스 역할 키·볼타 API 인증 정보를 봇 또는 브라우저에 주지 않는다. test/live는 시도에 고정해 환경을 바꾼 키로 다른 시도를 완료하지 않는다. 회계증빙과 그 결재 증적은 계획서의 회계 증빙 5년 보관 기준에 맞춰 연결 보관하고, 접속 기록은 1년 이상·월 1회 점검을 기준으로 한다. 정확한 문서별 보존·파기 기산점은 세무사/운영 담당 확인 필요다. [계획서 8장](PLAN-v2.md)

## 9. 운영 DB 변경 SQL 초안과 반영 규칙

아래는 **검토용 SQL 초안**이다. 1A 9장에 따라 구현 시 `shared/erp-schema.ts` 정의에서 `npx drizzle-kit export --dialect postgresql --schema shared/erp-schema.ts`로 출력해 필요한 차이만 대조한다. 사용자 확인 후 운영 담당자가 **simda 프로젝트의 simda_app** 연결로 트랜잭션 안에서 반영한다. `drizzle-kit push`, Supabase `apply_migration` 사용 금지. 기존 활동 entity/action은 소스상 text이므로 허용값·표 이름·라벨 추가는 구현 변경이다. 운영 CHECK의 별도 존재 여부는 반영 전 확인 필요다. [1A DB 반영 규칙](PHASE1A-DESIGN.md) · [현재 표 정의](../../shared/erp-schema.ts)

```sql
BEGIN;
DO $$
BEGIN
  IF current_user <> 'simda_app' THEN
    RAISE EXCEPTION 'simda_app 연결이 필요합니다';
  END IF;
END;
$$;

-- 현장과 거래처의 소속을 하나의 FK로 검증한다.
ALTER TABLE public.erp_sites
  ADD CONSTRAINT erp_sites_id_client_unique UNIQUE (id, client_id);

CREATE SEQUENCE public.erp_bill_number_seq;
CREATE TABLE public.erp_bills (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id text UNIQUE,
  notion_edited_at timestamptz,
  notion_customer_ids uuid[],
  notion_status text,
  notion_requested boolean,
  notion_invoiced boolean,
  notion_reference text,
  title text,
  bill_no text UNIQUE,
  client_id uuid REFERENCES public.erp_clients(id),
  site_id uuid,
  item_name text,
  industry text,
  supply_month date CHECK (extract(day FROM supply_month) = 1),
  written_on date,
  tax_type text CHECK (tax_type IN ('TAXABLE','TAX_FREE')),
  supply_amount bigint CHECK (supply_amount BETWEEN 1 AND 9007199254740991),
  tax_amount bigint GENERATED ALWAYS AS
    (CASE WHEN tax_type = 'TAXABLE' THEN (supply_amount + 5) / 10 END) STORED,
  total_amount bigint GENERATED ALWAYS AS
    (CASE tax_type WHEN 'TAXABLE' THEN supply_amount + (supply_amount + 5) / 10
                   WHEN 'TAX_FREE' THEN supply_amount END) STORED,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN
    ('draft','requested','approved','issuing','issued','failed','cancelled','review')),
  content_version bigint NOT NULL DEFAULT 1 CHECK (content_version > 0),
  bolta_reference text,
  bolta_key text UNIQUE CHECK (bolta_key IS NULL OR btrim(bolta_key) <> ''),
  nts_transaction_id text UNIQUE CHECK (nts_transaction_id IS NULL OR btrim(nts_transaction_id) <> ''),
  issue_error text CHECK (length(issue_error) <= 2000),
  issued_at timestamptz,
  last_checked_at timestamptz,
  reviewed_by uuid REFERENCES public.erp_staff(id),
  reviewed_at timestamptz,
  review_reason text,
  created_by uuid REFERENCES public.erp_staff(id),
  creation_key uuid,
  creation_input jsonb CHECK (jsonb_typeof(creation_input) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (site_id, client_id) REFERENCES public.erp_sites(id, client_id),
  CHECK (site_id IS NULL OR client_id IS NOT NULL),
  CHECK (total_amount <= 9007199254740991),
  CHECK ((status = 'issued') = (nts_transaction_id IS NOT NULL)),
  CHECK (issued_at IS NULL OR status = 'issued'),
  CHECK (status <> 'review' OR source_id IS NOT NULL),
  CHECK (status <> 'issuing' OR bolta_reference IS NOT NULL),
  CHECK (status NOT IN ('requested','approved') OR
    (client_id IS NOT NULL AND supply_month IS NOT NULL AND written_on IS NOT NULL
     AND tax_type IS NOT NULL AND supply_amount IS NOT NULL
     AND NULLIF(btrim(item_name),'') IS NOT NULL)),
  CHECK (source_id IS NOT NULL OR
    (created_by IS NOT NULL AND creation_key IS NOT NULL AND creation_input IS NOT NULL
     AND bill_no IS NOT NULL AND NULLIF(btrim(title),'') IS NOT NULL)),
  UNIQUE (created_by, creation_key)
);
ALTER SEQUENCE public.erp_bill_number_seq OWNED BY public.erp_bills.bill_no;
-- 신규 생성 경로만 'ERP-' || nextval('public.erp_bill_number_seq')로 번호를 넣는다.
-- 이관은 번호를 명시한다. NULL인 원본도 그대로 둔다.

CREATE TABLE public.erp_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL,
  bill_id uuid NOT NULL REFERENCES public.erp_bills(id),
  requested_by uuid NOT NULL REFERENCES public.erp_staff(id),
  assigned_to uuid NOT NULL REFERENCES public.erp_staff(id),
  requested_at timestamptz NOT NULL DEFAULT now(),
  request_key uuid NOT NULL,
  target_version bigint NOT NULL CHECK (target_version > 0),
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  snapshot_total bigint NOT NULL CHECK (snapshot_total BETWEEN 1 AND 9007199254740991),
  state text NOT NULL CHECK (state IN
    ('pending','approved','rejected','closed','consumed')),
  decided_by uuid REFERENCES public.erp_staff(id),
  decided_at timestamptz,
  decision_reason text,
  closed_at timestamptz,
  closed_reason text,
  slack_team_id text,
  slack_dm_channel text,
  slack_dm_ts text,
  slack_rendered_state text,
  slack_receipt_ts text,
  CHECK (num_nonnulls(slack_team_id, slack_dm_channel, slack_dm_ts) IN (0, 3)),
  UNIQUE (slack_team_id, slack_dm_channel, slack_dm_ts),
  CHECK (kind = 'tax_invoice_issue'),
  CHECK ((decided_by IS NULL) = (decided_at IS NULL)),
  CHECK (decided_by IS NULL OR decided_by = assigned_to),
  CHECK (state NOT IN ('approved','rejected','consumed') OR decided_by IS NOT NULL),
  CHECK (state <> 'pending' OR decided_by IS NULL),
  CHECK (state <> 'rejected' OR NULLIF(btrim(decision_reason),'') IS NOT NULL),
  CHECK (decided_by IS DISTINCT FROM requested_by OR NULLIF(btrim(decision_reason),'') IS NOT NULL),
  CHECK (state <> 'closed' OR
    (closed_at IS NOT NULL AND NULLIF(btrim(closed_reason),'') IS NOT NULL)),
  UNIQUE (requested_by, request_key),
  UNIQUE (bill_id, id)
);
CREATE UNIQUE INDEX erp_approvals_one_active
  ON public.erp_approvals (kind, bill_id) WHERE state IN ('pending','approved');

-- 결재 대상·요청자·제출본은 확정 후 DB에서도 바꿀 수 없다.
CREATE FUNCTION public.erp_keep_approval_request() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.kind, NEW.bill_id, NEW.requested_by, NEW.assigned_to, NEW.requested_at,
         NEW.request_key, NEW.target_version, NEW.snapshot, NEW.snapshot_total)
     IS DISTINCT FROM
     ROW(OLD.kind, OLD.bill_id, OLD.requested_by, OLD.assigned_to, OLD.requested_at,
         OLD.request_key, OLD.target_version, OLD.snapshot, OLD.snapshot_total)
  THEN RAISE EXCEPTION '승인 요청 원본을 변경할 수 없습니다';
  END IF;
  IF OLD.decided_at IS NOT NULL AND
     ROW(NEW.decided_by, NEW.decided_at, NEW.decision_reason) IS DISTINCT FROM
     ROW(OLD.decided_by, OLD.decided_at, OLD.decision_reason)
  THEN RAISE EXCEPTION '기록된 승인 결정을 변경할 수 없습니다';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.erp_keep_approval_request() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER erp_keep_approval_request BEFORE UPDATE ON public.erp_approvals
  FOR EACH ROW EXECUTE FUNCTION public.erp_keep_approval_request();

CREATE TABLE public.erp_bill_issue_attempts (
  reference text PRIMARY KEY CHECK (btrim(reference) <> ''),
  bill_id uuid NOT NULL REFERENCES public.erp_bills(id),
  approval_id uuid UNIQUE,
  origin text NOT NULL CHECK (origin IN ('erp','notion')),
  environment text CHECK (environment IN ('test','live')),
  started_at timestamptz NOT NULL,  -- 구형 이관 건은 유예 시작 기준
  last_checked_at timestamptz,
  state text NOT NULL CHECK (state IN ('pending','completed','failed','review','withdrawn') AND (state <> 'withdrawn' OR origin = 'notion')),
  issuance_key text UNIQUE,
  nts_transaction_id text UNIQUE,
  failure_reason text CHECK (length(failure_reason) <= 2000),
  ended_at timestamptz,
  FOREIGN KEY (bill_id, approval_id) REFERENCES public.erp_approvals(bill_id, id),
  CHECK ((origin = 'erp') = (approval_id IS NOT NULL)),
  CHECK (origin <> 'erp' OR environment IS NOT NULL),
  CHECK ((state IN ('completed','failed','withdrawn')) = (ended_at IS NOT NULL)),
  CHECK ((state = 'completed') = (nts_transaction_id IS NOT NULL)),
  UNIQUE (bill_id, reference)
);
CREATE UNIQUE INDEX erp_bill_attempt_one_open ON public.erp_bill_issue_attempts (bill_id)
  WHERE state IN ('pending','review');
ALTER TABLE public.erp_bills ADD CONSTRAINT erp_bill_current_attempt_fk
  FOREIGN KEY (id, bolta_reference) REFERENCES public.erp_bill_issue_attempts(bill_id, reference)
  DEFERRABLE INITIALLY DEFERRED;

CREATE INDEX erp_bills_queue_idx ON public.erp_bills (status, last_checked_at NULLS FIRST, updated_at, id)
  WHERE status IN ('approved','issuing');
CREATE INDEX erp_bills_date_idx ON public.erp_bills (written_on DESC NULLS LAST, id);
CREATE INDEX erp_bills_client_date_idx ON public.erp_bills (client_id, written_on DESC);
CREATE INDEX erp_bills_issued_month_idx ON public.erp_bills (client_id, supply_month)
  WHERE status = 'issued';
CREATE INDEX erp_approval_inbox_idx ON public.erp_approvals (assigned_to, state, requested_at, id);

ALTER TABLE public.erp_bills ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.erp_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.erp_bill_issue_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.erp_bills, public.erp_approvals, public.erp_bill_issue_attempts
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON SEQUENCE public.erp_bill_number_seq FROM PUBLIC, anon, authenticated;
COMMIT;
```

소유자는 생성 시 `current_user=simda_app`로 확정한다. 익명용 정책을 만들지 않고 1A와 같이 서버 소유자 경로를 쓴다. 이관 트랜잭션은 청구 → 추적 가능한 기존 시도 → 현재 참조 연결 순서로 삽입한다. 참조 없는 과거 완료 건에는 가짜 시도를 만들지 않는다. 이관 시도 행의 `ended_at`은 종결 증거를 기록한 시각이며 실제 발행 시각은 `erp_bills.issued_at`에서 따로 관리한다. 참조 미상의 구형 키는 먼저 상세 조회로 확인하고, 원래 참조나 구형 규칙의 근거를 모르는 경우 review에서 처리한다. 원본에 ERP-숫자가 있으면 미리보기에서 다음 번호를 표시한다. 동결 이관 마지막에 원본·ERP의 최대 번호 다음으로 시퀀스를 맞추며 이미 더 앞선 시퀀스는 유지한다.

**운영 반영 확인용 조회**(설계 단계 미실행). 아래 세 표 모두 owner=simda_app, relrowsecurity=true, 익명/로그인 클라이언트의 유효 권한 행 0, 새 정책 0개여야 한다. 시퀀스의 주인·권한도 확인한다. 운영 적용 시 트랜잭션 안에서 먼저 검사해 불일치면 커밋을 중단하고, 커밋 후 새 연결에서 다시 확인한다.

```sql
SELECT c.relname, pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relname IN
  ('erp_bills','erp_approvals','erp_bill_issue_attempts','erp_bill_number_seq');

SELECT t.name, r.name AS grantee, p.priv
FROM (VALUES ('erp_bills'),('erp_approvals'),('erp_bill_issue_attempts')) t(name)
CROSS JOIN (VALUES ('anon'),('authenticated')) r(name)
CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('DELETE'),
                   ('TRUNCATE'),('REFERENCES'),('TRIGGER')) p(priv)
WHERE has_table_privilege(r.name, 'public.' || t.name, p.priv);

SELECT r.name, p.priv
FROM (VALUES ('anon'),('authenticated')) r(name)
CROSS JOIN (VALUES ('USAGE'),('SELECT'),('UPDATE')) p(priv)
WHERE has_sequence_privilege(r.name, 'public.erp_bill_number_seq', p.priv);

SELECT tablename, policyname FROM pg_policies
WHERE schemaname = 'public' AND tablename IN
  ('erp_bills','erp_approvals','erp_bill_issue_attempts');
```

## 10. 결정된 사항과 남은 질문

**결정됨.** 한 문서에 같은 과세유형의 품목 1~16줄을 허용한다. 문서 공급가액과 세액은 각각 줄 금액의 합이다. 부가세 포함 요청은 줄별 역산값이 원래 금액과 일치하는지 확인한다. 승인 직후 한 건 발행, 09시 미선점/미결 복구, 대표의 웹 재시도, 활성 owner 결재 및 사유 있는 자기승인, 건별 과세·면세 선택, 슬랙 승인·반려와 사유 모달을 1B에 포함한다. 승인 알림의 설계안은 지정 owner DM이다. 기한 경과는 3장 근거에 따라 ERP 정발행을 차단한다.

| 남은 사용자 질문 | 추천안 |
|---|---|
| 신규 청구 번호를 어떻게 붙일까요? | 원본 번호를 유지하고 신규는 ERP-일련번호. 원본 접두어 충돌은 미리보기에서 확인한다. |
| 이관 건 중 발행 여부·공급월·과세유형이 불명확하면 누가 확인할까요? | 대표가 원본 볼타 기록·거래 증빙을 대조하고 세무 구분은 필요 시 세무사에게 확인한다. 확인 전에는 해당 건의 신규 발행을 막는다. |
