# ERP 2A 설계 — 문의·견적·전자서명·정기 청구

작성 2026-12-03. 심다 대표(owner)와 박근수(member)가 쓰는 영업 흐름이다. 1A·1B·1C·1B+는 운영 배포된 기반으로 둔다. **완료 기준은 “견적을 보내 고객이 서명하고, 계약이 정기 청구로 이어짐”이다.** 여기서 생성되는 청구의 첫 상태는 1B의 초안이다. [로드맵 1~5장](ROADMAP.md) · [계획서 4·8장](PLAN-v2.md) · [1A 공통 화면과 DB 규칙](PHASE1A-DESIGN.md) · [1B 청구·결재](PHASE1B-DESIGN.md) · [1C 수납](PHASE1C-DESIGN.md) · [1B+ MCP 확정](PHASE1BP-MCP-DESIGN.md)

## 0. 사용 흐름과 범위

| 누가 | 하는 일 | 화면에서 확인할 결과 |
|---|---|---|
| 박근수 | 홈페이지에 들어온 사무실 식물관리 문의를 열고 거래처·현장을 연결한 뒤 방문 상담일을 정한다. | 기회 카드에 담당·다음 할 일이 나타나고, 예정일에는 ‘오늘’에도 보인다. |
| 박근수 → 대표 | 월 관리비와 방문 조건을 넣은 견적을 미리 보고 발송 승인을 요청한다. 대표가 고객 주소·금액·판을 확인한다. | 승인한 바로 그 PDF와 서명 요청이 한 건 생성된다. 발송 상태와 열람 시각을 각각 본다. |
| 고객 | 메일의 링크를 열어 계약 조건을 확인하고 이름·손 서명·동의를 제출한다. | 서명과 증명 쪽이 붙은 PDF를 받고, 대표는 같은 파일을 ERP에서 내려받는다. 연결된 드라이브에도 사본이 저장된다. |
| ERP → 대표 | 서명한 월 관리 계약의 공급월이 되면 월정액 품목으로 청구 초안을 만든다. 정원 시공·실내 큐레이션 단건은 담당자가 실제 공급일을 확인해 한 번 만든다. | 계약 상세에서 1B 청구 번호를 누를 수 있다. 세금계산서 발행은 기존 1B 결재를 거치며, 발행 후 입금·미수는 1C가 처리한다. |

2A의 계약 문서는 **거래 조건을 포함한 서명용 견적서**다. 서명 시 그 판이 계약 원본이 되므로 고객에게 같은 내용을 두 번 입력받지 않는다. 별도 양식이나 기관 지정 서명·조달 절차가 필요한 건은 ‘기관 절차’ 할 일로 담당자에게 넘긴다. 2B에서 현장 방문·보고서와 추가 작업을, 2C에서 재고·매입을 연결한다. 2A의 품목명은 재고 출고를 일으키지 않는다.

## 1. CRM과 다음 할 일

| 기회 카드·상세의 칸 | 입력·표시 규칙 |
|---|---|
| 제목·출처·원접수 | ‘을지로 사무실 월관리 상담’. 출처는 홈페이지 예약·홈페이지 B2B 문의·전화·소개·이메일·기타. 홈페이지 건은 원본 종류·접수 ID를 보존한다. |
| 거래처·현장·연락처 | 문의 단계는 거래처 없이 접수한다. 검색으로 기존 거래처를 고르거나 ‘이름으로 거래처 추가’에서 이름만 필수로 기존 거래처 생성 검사를 쓴다. 같은 이름 후보를 보여 주고 직원이 고른다. 현장은 해당 거래처 소속만 선택한다. 고객 연락처는 목적별 전용 칸에 둔다. |
| 단계 | 문의 → 상담 → 견적 발송 → 서명 완료, 별도 실패. 상담 전후 이동은 담당자가, 발송·서명 완료는 해당 판의 발송 증거·서명 커밋이 기록한다. 체결 계약이 없는 기회를 실패 처리할 때 사유를 받고 열린 초대·대기 결재를 같은 트랜잭션에서 닫는다. 재상담은 사유를 남겨 다시 연다. 서명 완료 건은 계약 절차에서 후속 처리한다. |
| 예상 금액·담당 | 예상액은 원 단위 정수. 빈 값은 ‘미정’으로 표시하고 0원과 구분한다. 담당은 활성 직원, 홈페이지 접수 기본 담당은 대표. 담당 비활성 시 ‘재배정 필요’를 대표의 오늘에 올린다. |
| 다음 할 일 | ‘12월 7일까지 박근수가 현장 실측’. 날짜(KST)·담당·내용을 하나로 예약하고 완료·기한 변경·후속 예약을 활동에 남긴다. 대표는 전체/내 것, 직원은 기본 내 것과 업무 권한에 따른 전체 보기를 쓴다. |

**예약·문의 자동 접수.** `/support/booking`의 `POST /api/bookings`와 `/support/b2b`의 `POST /api/b2b-proposals`가 저장한 신규 건을 각각 기회 한 건으로 받는다. `/support`의 전화·메일 링크는 직원이 수동 접수한다. 접수 시각·출처·정제한 제목과 필요한 연락 수단만 옮기고 자유 본문·첨부는 복제하지 않는다. 기존 접수 응답·확인 메일과 CRM 전환 실패를 분리한다. 활성화 시각 이후 저장된 두 원본 표를 누락 대조 작업이 다시 읽고 `(source, source_id)` 고유 키로 수렴시킨다. 이미 보관한 기회도 다시 만들지 않는다. 공개 입력으로 거래처 생성·발송·봇 호출을 할 수 없다. [홈페이지 라우팅](../../client/src/App.tsx) · [접수 저장과 알림](../../server/routes.ts) · [원본 표](../../shared/schema.ts)

**공통 칸반.** 단계·카드·허용 이동·이동 결과를 입력받는 `ErpKanban`을 `ErpList`와 같은 조회 조건에 붙인다. PC는 열 사이 드래그 또는 카드의 ‘단계 이동’, 폰은 가로 단계 탭과 세로 목록, 키보드는 버튼·목록 선택을 쓴다. 발송 열로 옮기면 해당 판의 발송/전달 확인 화면, 서명 완료 열은 서명 진행 화면을 연다. 서버에 허용 전이·예상 버전을 보내고 충돌하면 원래 카드와 최신 상태를 되돌려 보여 준다. 빈 열·건수·로딩·오류·44px 터치를 처리한다. ‘오늘’에는 기한 지난 일과 오늘 할 일을 묶고 날짜·담당·원본 링크·완료 버튼을 둔다. 기존 오늘 재무 카드와 집계는 그대로 이용한다.

## 2. 견적서·PDF·발송 결재

**견적 작성.** 거래처와 기회, 거래처에 속한 현장, 고객 수신 이메일, 계약 유형(정기관리/단건), 공급자 업종, 작성일·유효일, 업무 내용·조건을 받는다. 드라이브 연결 시 해당 판을 보관할 계정·폴더를 고른다. 팀 기본 폴더는 owner가 허용한 경우에만 제시하고 미지정은 ‘ERP에만 저장’으로 기록한다. 서명 요청 전 정기관리는 현장·방문 주기·월정액·시작/종료일·자동 갱신 여부와 갱신 조건이 필수다. 단건은 시공 또는 납품 범위와 일정·대금 조건을 적는다. 견적 제목·품목·계약조건은 발송 전에 ERP 입력 정제·금칙 검사를 거친다. 고객 서명 주소와 거래처의 세금계산서 이메일은 별도 용도로 표시한다.

| 계산 | 규칙과 예 |
|---|---|
| 품목 1~16줄 | 식물·화분·시공비·관리비 등 이름, 수량(양의 정수, 단위 ‘개/회/식/월’), 단가(공급가 기준 원), 줄 전체 할인액(원). `줄 공급가액 = 수량 × 단가 − 할인액`. 할인은 0 이상, 할인 후 줄 공급가액은 1원 이상. 정수 연산과 1B 안전 정수 상한을 중간값·합계까지 검사한다. |
| 과세·면세 | 한 견적은 한 과세유형·한 청구 주기. 혼합 거래는 과세/면세 또는 월정액/일회 비용별로 견적을 나눠 같은 기회에 연결한다. 업종·품명으로 면세를 추정하지 않는다. ‘부가세 포함’ 입력을 받는 경로는 1B의 금액 기준 확인·역산을 거쳐 표시한 공급가를 확정한다. |
| 금액 고정 | `lineAmounts`로 줄별 과세 세액을 반올림한 뒤 합산한다. 면세 세액은 NULL(‘해당 없음’). 예를 들어 공급가 10,005원 두 줄은 공급가 20,010원·세액 2,002원·합계 22,012원이다. 정기 견적의 ‘월 합계’와 계약 전체 금액을 혼동하지 않도록 ‘월’ 단위를 PDF에도 인쇄한다. 청구에는 같은 순서의 `{name,supplyAmount}`를 넘긴다. [1B 금액 함수](../../shared/erp-billing.ts) · [청구 입력](../../server/erp/billing-domain.ts) |
| 번호와 판 | 최초 저장 때 서버 시퀀스로 `Q-2026-000123`(최초 저장 시점의 서울 연도 + 전체 기간 통산 일련번호, 6자리 이상)을 부여한다. 작성일은 서울 오늘 기준 앞뒤 1년까지 허용한다. 유효일이 지난 초안은 고정할 수 없다. 새 판의 작성일은 서울 오늘, 기본 유효일은 30일 뒤다. 초안은 내용 버전으로 동시 편집을 검사한다. 첫 발송판은 ‘1판’. 승인 요청 시 PDF·업무 조건·수신처·유효일·서식 및 직인 판·원본 해시를 동결한다. 반려·철회·수정은 복제하여 다음 판, 같은 번호의 과거 판과 결정은 계속 열람 가능하다. 번호의 빈 자리는 재사용하지 않는다. |

**서식과 미리보기.** A4 첫 쪽에 심다 상호·사업자 정보·담당 연락처, 고객 법인명·현장, 번호·판·유효일, 품목표·합계, 뒤쪽에 업무·계약조건과 서명란을 둔다. 회사 정보가 빠진 초안에는 누락 칸을 표시한다. ②에서는 대표만 직인을 선택하고 직인이 찍힌 판의 PDF를 열거나 고정할 수 있다. 새 판은 무직인으로 시작한다. 직인은 8비트 PNG를 한 줄 Base64로 등록하며 설정이 없어도 무직인 견적을 만든다. ③에서는 해당 판과 원본 해시에 대한 대표의 발송 승인을 확인한 뒤 승인된 직인 원본을 전달한다. 글꼴 파일·서식·직인은 서버에 버전 고정한다(생성 방식과 글꼴은 아래 ‘PDF 생성’). 표 머리글 반복·한글 줄바꿈·긴 상호·쪽 번호·금액 소계를 점검한다. 미리보기와 다운로드는 **서버가 생성한 동일 PDF 바이트**를 쓴다. 초안 표시는 UI/별도 초안 PDF에 두고, 결재 화면은 실제 최종 발송 바이트를 보여 준다. 계약 증명 쪽도 같은 서식을 쓴다. 대표가 선택한 직인은 비공개 서식 자산으로 보관한다. PDF 원본·완료본은 ERP 전용 비공개 바이트 저장소(2인 규모 기본안은 9장의 DB `bytea`)에 둔다. 기존 홈페이지 공개 업로드 경로에서 분리한다. [공개 업로드 경로](../../server/routes.ts)

**PDF 생성.** 글자가 들어가는 쪽(견적 원본·초안 PDF·서명 증명 쪽)은 모두 `pdfkit@0.21.0`이 그린다. `pdf-lib@1.17.1`은 완료본을 만들 때 원본 불러오기·서명 그림 얹기(`drawImage`, PNG)·증명 쪽 붙이기(`copyPages`)·저장만 맡는다. pdf-lib에는 글꼴을 넣지 않고 `@pdf-lib/fontkit`은 설치하지 않는다. 조사 실험에서 pdf-lib에 한글 글꼴을 넣은 세 방식이 모두 깨졌다(글자가 그려지지 않거나 간격·글자 추출이 어긋남). 품목표는 pdfkit 내장 `doc.table()`을 쓰지 않는다(60행 8.9초). `heightOfString`으로 행 높이를 재서 직접 그리고, 아래 여백을 넘으면 `addPage()` 뒤 머리글 행을 다시 그린다(60~200행 0.2~0.3초). 쪽 번호 `n / 전체`는 `bufferPages: true`로 모았다가 마지막에 `switchToPage`로 찍는다. 원본을 그릴 때 서명란 좌표(쪽·x·y·폭·높이)를 함께 계산해 원본 PDF와 같이 동결하고, 완료본은 그 좌표를 쓴다. 검수는 `pdftotext` 글자 추출만으로 통과시키지 않고 `pdftoppm`으로 그림을 떠서 본다(글자 추출은 정상인데 그림에서 글자가 빠지는 경우가 실험에서 나왔다). 헤드리스 크롬과 `@react-pdf/renderer`는 쓰지 않는다. [조사 1장](PHASE2A-RESEARCH.md)

**글꼴.** Pretendard 1.3.9 TTF 원본 두 개(`Pretendard-Regular.ttf`, `Pretendard-Bold.ttf`, 합계 약 5.4MB)를 `server/erp/fonts/`에 둔다. 같은 폴더에 배포판의 SIL OFL 1.1 라이선스 문서를 고치지 않고 `OFL.txt`로 두고, 배포 함수에도 함께 복사한다. pdfkit이 문서마다 쓴 글자만 부분 집합으로 넣는다(OFL이 허용, 문서 라이선스는 바뀌지 않음). 미리 줄인 글꼴 파일은 만들지 않는다. 줄인 파일을 ‘Pretendard’ 이름으로 실으면 예약 글꼴 이름 조건에 걸릴 수 있고 `햏` 같은 드문 글자가 빠진다. TTF가 OTF보다 PDF가 작다(60행 10.7KB 대 32.6KB). 런타임에 외부에서 글꼴을 받지 않고 pdfkit 표준 글꼴(Helvetica)도 쓰지 않는다.

**빌드 변경(② 배포에 포함).** `script/vercel-build.mjs` 세 곳을 같은 커밋에서 바꾼다. 하나라도 빠지면 묶인 함수에서 pdfkit이 돌지 않는다(조사 실험으로 확인).

1. 배너를 `import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);`로 바꾼다. pdfkit ESM 번들도 `createRequire`를 가져와 `Identifier 'createRequire' has already been declared`로 함수가 시작하지 않는다.
2. `node_modules/unicode-properties/data.trie`를 `api.func/data.trie`로, `server/erp/fonts/`의 TTF 두 개와 `OFL.txt`를 `api.func/fonts/`로 복사한다. 묶인 fontkit은 실행 중 `new URL('./data.trie', import.meta.url)`을 읽는다.
3. 문서는 Pretendard-Regular.ttf를 한 번 읽어 둔 버퍼를 `new PDFDocument({ font: … })`에 넘겨 패키지 폴더의 Helvetica를 읽지 않게 한다.

PDF 모듈을 `server/erp/` 바로 아래에 두면 `new URL('./fonts/…', import.meta.url)` 하나가 로컬 `tsx`에서는 `server/erp/fonts/`, 번들에서는 `api.func/fonts/`를 가리킨다. 글꼴 바이트는 모듈 범위에서 한 번만 읽는다. 운영에 쓰지 않는 `npm run build`(dist, 패키지 외부화)는 바꾸지 않는다.

**외부 발송 승인.** `erp_approvals.kind='quote_send'`의 대상은 견적의 특정 판이다. `snapshot`에 스키마 판, 견적 번호·판·내용 버전, 고객/회사 수신처, 금액·세액, 유효시각, 원본 SHA-256, 전달 방식과 ‘서명 후 양쪽 완료본 송부’를 명시한다. 요청 때 지정한 활성 owner가 ERP 승인함이나 지정 슬랙 DM에서 승인한다. 대표 자기 요청도 같은 화면에서 수신처·판·합계를 다시 확인하고 사유를 입력한다. 반려·철회·담당 대표 비활성·수신처 변경·유효기간 경과는 미사용 요청을 닫는다. 주소·본문을 고치면 새 판으로 다시 요청한다. 승인·사용·초대 생성은 대상 잠금과 요청 키로 한 번만 수행한다. 2A 견적은 지정 대표의 슬랙 DM에 승인할 판·수신처·금액·전달 방식과 ERP 결재 상세 링크를 보낸다. 기존 DM 결재 버튼에 같은 자기승인 요건을 적용한다. 1B 발행·1C 출금의 기존 웹/슬랙 결정은 각 종류의 처리기를 유지한다. [공통 승인 진입점](../../server/erp/workspace-routes.ts) · [결정과 발행](../../server/erp/billing-service.ts)

## 3. 전자서명과 완료본 송달

1. 승인한 판에 서버가 32바이트 난수로 서명 토큰을 만든다. 메일에는 고정 HTTPS 도메인의 `/sign#<token>`을 넣고 DB에는 SHA-256 해시와 만료만 둔다. 만료는 발급 후 7일과 견적 유효일(KST 마지막 날의 다음 자정) 중 먼저 오는 시각이다. 일반 GET은 안내 틀만 연다. 고객이 ‘내용 보기’를 누르면 프래그먼트를 주소에서 지우고 본문으로 교환해 요청 1건에만 쓸 보안 세션(HttpOnly·Secure·SameSite)을 받는다. 만료·회수는 이미 열린 세션에도 매 요청 적용한다.
2. 유효한 열람에서만 서버 시각·요청 ID·IP·User-Agent를 열람 이력에 남긴다. 보안 스캐너의 GET/HEAD와 메일 접수만으로 ‘고객 확인’을 표시하지 않는다. PDF/텍스트 요약으로 품목·월정액·방문·갱신·유효일을 읽고, 고객이 실제 서명자 이름·기관 내 자격을 입력하고 손가락/마우스로 서명하거나, 같은 화면의 **‘이름 입력으로 서명’(타자 서명)**을 고른다. 그린 서명은 지우고 다시 그릴 수 있다. 그리기 칸은 의존성 없이 `<canvas>`와 Pointer Events로 만든다. `touch-action: none`(없으면 폰에서 화면이 스크롤됨), `setPointerCapture`, `pointerup`·`pointercancel` 종료, `devicePixelRatio` 배율, 획 점 배열 보관 후 크기·방향이 바뀌면 다시 그리기, 360px 폰 기준 약 328×160px, ‘지우기’와 빈 서명(획 0개) 막기를 둔다. 캔버스에는 `role="img"`와 “손가락이나 마우스로 서명하세요. 어렵다면 아래 이름 입력을 쓰세요” 안내 라벨을 단다. 타자 서명은 화면 낭독기·키보드·운동 장애 사용자의 대안이다. 전자서명법 제2조의 전자서명은 형태를 가리지 않으므로 이름 입력과 동의 체크도 서명이다. 동의 체크·이름·버튼은 기본 HTML 요소라 키보드로 된다. 선 모양에 불만이 나오면 `signature_pad@5.1.8`(의존성 없음, gzip 4.8KB)로 바꾼다. 동의 체크는 기본 해제. 계약 조건, 전자서명 의사, 증명 쪽의 수집 항목·이용 목적·보존 안내를 제출 전에 읽게 하고 동의 문안 판을 고정한다. 기관이 별도 인증을 요구하면 담당자 연락 경로를 표시한다. 이메일 보유·이름·그림만으로 서명자의 대리권을 보증할 수 없으므로 필요한 건은 직원이 기관 절차를 확인한다.
3. 제출 시 동일 출처·CSRF nonce, 유효 토큰/세션, 현재 판·원본 해시, 이름·유효한 서명 그림·명시적 동의를 서버가 재검사한다. 그린 서명은 크기·해상도 상한과 실제 디코딩·최소 획 수를 통과한 PNG만 받고 빈 획·SVG·외부 URL을 거절한다. 타자 서명은 서명자 이름과 같은 정제·길이 검사를 거친 문자열로 받는다. 증명 쪽에 서명자·자격, 승인한 수신처, 서명 시각(KST·UTC), 서버가 신뢰할 수 있는 접속 IP·기기 정보(수집 불가 시 ‘확인 불가’), 동의 문안 판·원본 PDF의 SHA-256을 기재한다. 문서 자체의 최종 해시는 파일 **밖의** 원장에 저장한다. 완료본은 서버에서 (1) pdfkit으로 증명 쪽 PDF를 만들고, (2) pdf-lib로 동결 원본을 불러 동결한 서명란 좌표에 서명 PNG를 `drawImage`로 얹고(타자 서명은 pdfkit이 이름만 그린 한 쪽 PDF를 `embedPdf`·`drawPage`로 같은 자리에 얹어 pdf-lib에 글꼴을 넣지 않는다), (3) 증명 쪽을 `copyPages`로 뒤에 붙여 저장한 뒤, (4) 그 바이트를 다시 해시한다. pdf-lib `save()`는 파일을 새로 쓰므로 완료본에서 원본 바이트를 꺼낼 수 없다. 원본 파일을 따로 보관하고 해시로 대조한다. PAdES 같은 암호학적 PDF 서명은 법이 요구하지 않아 붙이지 않는다.
4. 판과 기회를 잠그고 상태·기한·해시를 재검사한 한 트랜잭션에서 완료본·증거·계약·‘서명 완료’ 활동·양쪽 송달 예약을 함께 확정한다. 렌더 실패는 완료로 표시하지 않는다. 동시 서명/거절/재발송은 한 결정만 성공한다. 응답 유실 뒤 같은 제출은 기존 완료 상태만 안내한다. 완료 화면의 짧은 읽기 전용 세션으로 결과를 내려받고 종료한다. 이후 직원은 ERP 권한으로 완료본을 받는다. 판·바이트·서명 증거는 덮어쓸 수 없고 다운로드/드라이브 복구 시 저장 해시와 비교한다.
5. 고객·심다 보관 메일에 각각 같은 완료본 PDF를 첨부한다. 고객 주소는 승인 시 고정하며 대표에게 고객 주소 목록을 노출하는 단체 메일을 만들지 않는다. 계정·폴더가 지정된 경우 같은 바이트를 드라이브에 저장한다. 고객 메일, 회사 메일, 드라이브 사본마다 ‘대기/처리 중/접수·저장/실패/결과 확인 필요’를 따로 보여 준다. 일부 실패해도 완료된 계약은 유지한다. 법적 근거·보관·메일 운영값은 아래, PDF·한글 글꼴은 2장에 정했다.

**증명 기록 12항목.** 증명 쪽과 DB 원장에 같이 남긴다. 증명 쪽에 다 넣기 어려운 원문(전체 User-Agent 등)은 원장에만 둔다. 시각은 서버 시각만 쓰고 브라우저 시각은 믿지 않는다. IP는 기존 `clientAddress(req)`(Vercel이 덮어쓴 `X-Forwarded-For`에서 Express가 얻는 `req.ip`)를 그대로 쓴다. [신뢰 IP](../../server/erp/mcp/transport.ts)

| # | 항목 | 남기는 값 |
|---|---|---|
| 1 | 문서 | 견적 번호·판, 파일명, 원본 PDF SHA-256, 요청 생성 시각·요청 직원, 발송 승인자·승인 시각 |
| 2 | 수신처 | 승인 때 고정한 고객 이메일, SMTP 접수 시각, Message-ID(수동 전달이면 ‘수동 전달’과 기록 시각) |
| 3 | 열람 | ‘내용 보기’ POST 시각(KST·UTC), IP, User-Agent. 여러 번이면 전부 |
| 4 | 확인 수단 | ‘이메일 링크’. 문자 인증을 붙이는 단계에서는 ‘+ 문자 인증’ |
| 5 | 서명자 | 입력한 실명, 소속·직위(법인 고객의 권한 표시) |
| 6 | 서명 | 그린 서명 PNG 또는 타자 서명 문자열, 입력 방식(그림/타자) |
| 7 | 동의 | 동의 문안 전문과 판, 체크 시각 |
| 8 | 제출 | 서버 시각(KST·UTC), IP, User-Agent |
| 9 | 완료본 해시 | 완료본 SHA-256. 파일 밖(원장·활동·완료 메일 본문)에만 |
| 10 | 완료본 송달 | 고객·회사 메일 접수 시각, 드라이브 저장 시각과 파일 ID |
| 11 | 이력 | 취소·만료·회수·재발송 |
| 12 | 개인정보 고지 | 고지 판(수집 항목·목적·보존 기간) |

9장 ③ 초안에 없는 열(서명 방식·타자 서명 문자열·개인정보 고지 판, 열람별 IP·User-Agent)은 `PHASE2A-03.sql`을 쓸 때 이 표에 맞춰 넣는다. 타자 서명이면 `signature_png`가 비므로 서명 방식별 CHECK로 PNG와 문자열 중 하나를 요구한다.

**법적 근거.** 이 서명은 당사자가 약정으로 고른 전자서명(전자서명법 제3조 제2항, 2020-12-10 시행 전부개정)으로 처리한다. 서명용 견적의 계약 조건과 동의 문안에 “이 계약은 전자서명으로 체결하며, 그 전자서명은 서명·기명날인과 같은 효력을 가진다”는 약정 문구를 넣는다. 전자문서는 열람할 수 있고 작성·송수신 당시 형태로 보존되면 서면으로 본다(전자문서 및 전자거래 기본법 제4조·제4조의2·제5조). 개정으로 공인전자서명의 추정력이 없어져 고객이 서명이나 내용을 다투면 심다가 입증해야 하므로, 위 증명 기록이 입증 근거다. 메일 링크는 그 메일함을 열 수 있었던 사람만 증명한다. 금액이 크거나 첫 거래면 담당자가 전화·메신저로 서명 여부를 확인해 활동에 남긴다. 법령이나 기관이 특정 인증 방식을 요구하는 건은 ‘기관 절차’로 돌린다.

**보관.** 원본 PDF·완료본·서명 그림·증명 원장은 계약 종료일이 속한 회계연도 장부 폐쇄 후 **10년** 보관한다(상법 제33조의 영업에 관한 중요서류, 국세기본법 제85조의3의 5년보다 길다). 서명 화면에서 수집 항목(이름·소속·서명·IP·기기)·목적·보존 기간을 알리고 그 고지 판을 고정한다. 서명 없이 닫힌 초대(거절·만료·회수)의 열람 IP·User-Agent는 닫힌 뒤 1년에 파기하고, 견적 판과 PDF는 견적 이력으로 남긴다. 보관 만료일은 계약·초대에 계산해 두고 파기 작업은 첫 만료 전에 별도 묶음으로 만든다(개인정보 보호법 제21조).

파기 묶음은 `purge_views_after`가 지난 미서명 건의 IP·기기만 NULL로 바꾸도록 `erp_sign_events.sign_preserve` 트리거에 예외를 두고 처리 시각을 기록한다. 서명 완료본을 ERP에서 내려받으면 직원·견적 판·시각을 활동에 기록한다. 승인 당시의 요청자·승인자 표시 이름은 [③ 보완 SQL](PHASE2A-03-R1.sql)을 적용한 이후 생성된 초대부터 보존한다.

**메일 운영값.** 기존 카페24 SMTP를 유지하고 메일 API로 바꾸지 않는다. 서명 요청 메일에는 PDF를 붙이지 않고 링크만 넣는다. 링크와 첨부가 같이 있는 ‘서명 요청’은 피싱 모양이라 스팸 점수가 오른다. 완료 메일에만 완료본(100KB 안팎)을 붙인다. From은 `SMTP_FROM`에 등록한 `simda.kr` 메일 주소를 쓴다. 발송 요청에서 회신 담당 이메일을 확인한다. 기본값은 견적의 공급자 담당 주소이며 대표가 확인한 주소를 `Reply-To`로 고정한다. DNS(Vercel DNS)에 `_dmarc.simda.kr` TXT `v=DMARC1; p=none; rua=mailto:<보고서 받을 주소>`를 추가하고 몇 주 보고서를 본 뒤 `quarantine`으로 올린다. SPF(`v=spf1 include:spf.cafe24.com ~all`)는 그대로 둔다.

| 예외 | 고객과 직원이 보는 결과 |
|---|---|
| 거절·만료 | 고객의 명시적 ‘거절’에 확인 단계를 두고 선택 사유와 시각을 기록한다. 만료는 서버 시각으로 즉시 집행한다. 두 경우 모두 해당 초대를 닫고 기회에 담당자 후속 할 일을 만든다. 거절과 영업 실패는 담당자가 구분한다. |
| 재발송·새 판 | 유효기간 안의 같은 PDF·같은 주소도 재발송은 새 발송 결재를 받는다. 같은 판에 열린 결재는 한 건, 교체 승인 시 기존 링크·열람 세션을 먼저 회수하고 새 초대 한 건을 연다. 유효기간 연장·수신처 교체는 새 판을 만든다. 새 판 채택 시 구판 초대를 닫고, 같은 견적에서 계약은 하나만 성립한다. 서로 다른 견적을 같은 기회에 더 보낼 수 있다. 이미 계약이 성립한 기회는 후속 견적의 거절·만료나 늦게 도착한 발송 통지로 단계가 뒤로 가지 않는다. |
| 메일 실패·수동 전달 | 기존 Nodemailer SMTP를 이용한다. 단 ③ 배포 **전에** `nodemailer`를 설치된 7.0.10에서 **10.6.3**으로 올린다. 7.0.10에는 주소 파서 DoS·수신자 오인 등 high 권고가 걸려 있고, 2A는 직원이 입력한 고객 주소로 보낸다. 7→10의 변경(8.0 오류 코드 `NoAuth`→`ENOAUTH`, 9.0 원격 첨부·OAuth2 요청 TLS 검증, 10.0 Node 20 이상)은 원격 첨부·OAuth2를 쓰지 않고 Node 24에서 도는 이 저장소에 거의 닿지 않는다. `@types/nodemailer`는 8.0.2. 업그레이드는 단독 커밋·배포로 하고, 기존 예약 확인 메일 경로와 카페24 TLS 예외로 시험 1통을 보낸 뒤 ③을 연다. 기존 예약 발송 함수는 SMTP 미설정 때 수신 주소를 로그에 적고 정상 반환하므로 ERP는 설정 없음·거절·수신처별 SMTP 접수·응답 유실을 명시적으로 기록한다. 접수는 고객 열람과 별도다. 초대 토큰 원문은 송달 시 메모리에만 둔다. 작업 선점 후 해시·만료를 커밋해 링크 활성화 → SMTP 호출, 중간 종료·응답 유실 시 `확인 필요`로 두고 자동 재송신하지 않는다. 새 승인으로 링크를 교체한다. SMTP가 없으면 ERP에 ‘자동 메일 꺼짐’을 표시하고, **수동 전달**로 별도 승인한 링크를 대표에게 한 번 보여 준다. 대표가 ‘전달함’으로 기록한 때 발송 단계로 옮긴다. 완료본은 고객 완료 화면·ERP에서 받을 수 있다. [현재 SMTP 처리](../../server/email.ts) |

**공개 페이지 경계.** ERP 관리자·거래처 API와 분리한 서명 전용 경로만 공개한다. URL·쿼리·분석 도구·오류 보고·메일 추적에는 토큰/서명/본문을 남기지 않는다. 초대·PDF 응답에는 `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex, nofollow`, 페이지에는 noindex 메타와 동일 출처 CSP를 적용한다. 검색 지도·외부 폰트·광고·추적 스크립트를 싣지 않는다. 미인증 IP와 요청별로 모든 인스턴스가 공유하는 속도 제한(초기 열람 분당 10회, 제출 분당 3회), 크기 제한·429를 적용한다. IP는 배포 플랫폼이 확인한 값만 쓰고 수신 헤더를 임의로 신뢰하지 않는다. 신뢰 IP가 없으면 공용 제한 버킷과 ‘확인 불가’를 사용한다. 없는/만료/회수 링크는 동일한 안내. 보통 활동·CSV·Slack·MCP에는 IP·기기·서명·수신처·비밀값이 나오지 않는다. [API 로그 경계](../../server/api-logging.ts) · [입력 정제와 출력 가림](../../shared/erp-validation.ts)

**서명 페이지 구현 결정.**

- **토큰.** `crypto.randomBytes(32).toString('base64url')`(43자)로 만들고 SHA-256 해시 고유 색인으로만 조회한다. 링크는 `https://simda.kr/sign#<token>`이다. 프래그먼트는 HTTP 요청에 실리지 않아 서버·Vercel 로그, `Referer`, 미리보기 봇에 가지 않는다. 화면 스크립트가 읽어 ‘내용 보기’ POST로 교환한 뒤 `history.replaceState`로 지운다. 토큰은 첫 열람에 소모하지 않는다. 메일 보안 스캐너가 먼저 열면 고객 링크가 죽기 때문이다.
- **공개 셸과 API.** Vercel에서 `/sign`을 Express 함수로 연결한다. 서버가 자체 HTML과 동일 출처의 `/sign-assets/` 스크립트·스타일만 제공하므로 채널톡, 외부 글꼴, 분석 스크립트가 로드되지 않는다. 셸과 서명 API는 no-store, no-referrer, noindex, nosniff, 동일 출처 CSP와 frame-ancestors none을 사용한다. 열람 POST로 교환한 보안 쿠키는 열람 ID별로 최대 30분, 완료본 다운로드 쿠키는 10분간 유효하다. PDF는 탭의 열람 ID·쿠키·CSRF가 일치할 때 받아 브라우저 안에서 열거나 내려받는다. 서명 응답을 받은 페이지가 양쪽 메일의 송달 처리를 요청한다. 페이지가 먼저 닫히면 09:30 크론이 원장에 남은 대기 건을 처리한다.
- **미리보기 봇.** 셸 OG는 사이트 공통 문구 그대로 둔다. 토큰이 프래그먼트라 카카오톡 스크랩(`kakaotalk-scrap`, `211.231.103.0/24`·`27.0.238.0/24`), `Slackbot-LinkExpanding`, 메일 보안 스캐너는 셸만 본다. GET·HEAD는 아무 상태도 바꾸지 않는다. User-Agent 차단은 하지 않고 원장에 그대로 남겨 나중에 봇 여부를 본다.
- **속도 제한.** `McpAccess.limit()`와 같은 DB 창 카운터에 서명 전용 종류(열람·제출)를 더한다. 키는 `clientAddress(req)`와 토큰 해시 두 가지이고, 429·`Retry-After`는 기존 `tooMany()`를 쓴다. [속도 제한](../../server/erp/mcp/access.ts)
- **PDF 보기.** iOS 사파리는 인라인 PDF를 보여 주지만 안드로이드 크롬은 내려받는다. 핵심 조건을 텍스트로 먼저 보이고 PDF는 ‘내려받기’로 둔다. `pdfjs-dist`로 화면에 그리지 않는다.

## 4. 계약·구독에서 1B 청구 초안까지

서명한 판 하나에 계약 한 건을 만든다. 계약 상세의 ‘서명한 조건’에는 PDF·거래처·현장·품목·단가·할인·세금·기간·갱신을 그대로 보여 준다. 정기관리는 **이 계약의 구독 칸**을 사용하고, 단건은 ‘공급일 확인 후 청구 초안 만들기’를 제공한다. 정기 구독 활성화와 단건의 청구 가능 상태는 유효한 서명 완료본이 전제다. ③ 배포에서 맺은 계약도 ④가 서명 시점의 조건으로 이어받는다. 구독의 월 금액은 거래처에 저장된 일반 월 관리비와 독립적이다.

| 상황 | 초안·갱신 처리 |
|---|---|
| 매월 정기 청구 | 서울 시각 매일 **09시대** 작업(아래 ‘크론 연결’)이 활성 계약의 청구 대상 월을 찾는다. 월초(해당 월에 처음 자격이 생긴 날 포함)부터 초안 한 건을 만든다. 공급월은 해당 월 1일, 작성일 기본값은 1B의 그 달 말일. 시작 전·종료 후의 달은 제외한다. 월중 시작·종료는 서명 PDF에 명시된 일부 월 조건을 따른다. 전액 약정은 월 전액을 적용한다. 일할 약정은 할인 후 품목 공급가에 실제 공급일수(양끝 포함)를 곱해 해당 월 일수로 나누고 줄별 원 단위 반올림 후 1B 세액을 계산한다. 기본 제안은 ‘일부 월 금액 별도 확인’이며 이때 전액을 자동 청구하지 않고 담당자 할 일로 보낸다. 직원이 고객과 합의한 근거와 품목·금액을 확인해야 그 월의 초안을 만들 수 있다. |
| 저장과 복구 | 계약을 잠그고 활성·기간·담당·현장·최신 약정·해당 월 원본을 재검사한다. 기존 ‘트랜잭션에 묶인 저장소 + billing.create’ 패턴으로 1B 초안과 출처 행을 **같은 트랜잭션**에 저장한다. `(contract_id, supply_month)` 고유 키는 크론·직원의 수동 재실행·담당 변경에도 같다. 1B 요청 키는 UUID, 자동 작업의 업무 담당은 활성 지정 직원, 시스템 활동에 실행 주체와 청구 번호를 기록해 담당자의 직접 작성과 구분한다. 담당이 비활성이면 대표에게 재배정 할 일을 남긴다. 그 달 초안이 편집·반려·발행·취소됐더라도 새로 만들지 않고 기존 청구 링크를 보여 준다. |
| 누락·기존 1B 건 | 중단 후 서명/개시월부터 미생성 월 중 최근 청구 가능한 달부터 따라잡는다. 도입 전월·지난 마감·같은 거래처/현장/공급월에 기존 유사 수기 청구가 있으면 ‘대조 필요’로 보낸다. 대표가 기존 청구를 연결하거나 별개 거래 사유를 확인한 뒤 생성한다. 서명보다 앞선 실제 서비스 기간은 소급 청구를 확인받는다. 미확인 월 하나가 다른 계약을 막지 않도록 건별 처리한다. |
| 단건 | 서명 뒤 실내 큐레이션 납품일·정원 시공 완료일을 담당자가 확인한다. 실제 공급월·작성일·동일 판의 할인 후 품목으로 1B 초안을 한 번만 만든다. 버튼 재클릭·나중의 공급일 변경으로 두 번째 초안이 생기지 않는다. |
| 갱신·종료 | 서명 시 자동 갱신 기본 해제. 선택했다면 갱신 단위(기본 1개월)·해지 통보기한·동일 조건을 PDF에 명시한다. 1개월 단위 자동 갱신은 7일 전, 그 밖의 갱신·만료는 30일·7일 전 담당자에게 Slack DM과 ‘오늘’ 알림을 한 번씩 보낸다. 해지 접수는 대표가 근거·효력일을 등록한다. 갱신 시 원기간·새 기간을 원장에 남기고 원본 PDF는 유지한다. 정해진 종료일이 지나면 자동 갱신 동의가 있는 건만 서명된 기준일로 기간을 늘리고 나머지는 만료한다. 금액·업무 범위 변경은 변경 견적에 다시 서명한다. 교체 계약에는 선행 계약과 효력일을 연결하고 같은 업무·같은 공급월이 겹치면 대조 후 생성한다. 해지 효력일에 겹치는 미발행 초안은 담당자에게 검토를 요청하고, 기발행 청구는 1B에서 처리한다. |
| 2B 연결 | 계약에 `client_id`, `site_id`, 방문 주기(주 1회·월 2회·월 1회 등)와 적용 기간을 둔다. 2B의 방문이 `contract_id`와 `site_id`를 참조한다. 2A는 방문 일정 생성과 추가 작업 청구를 예약하지 않는다. |

**크론 연결.**

- **별도 항목.** `vercel.json` `crons`에 기존 세금계산서 동기화와 따로 `{ "path": "/api/erp/subscriptions/sync", "schedule": "45 0 * * *" }`를 더한다. 두 작업의 실패를 서로 묶지 않는다. Vercel 크론은 UTC라 KST 09시 45분이고, Hobby 요금제는 지정한 시 안 아무 때(09:00~09:59)에 돌아서 ‘09시대’로 적는다. 인증은 `server/erp/routes.ts`의 `CRON_SECRET` Bearer 시간 일정 비교를 같이 쓴다. 크론은 운영 배포에서만 돌고 리디렉션을 따라가지 않는다. 이 프로젝트는 Build Output API로 배포하므로 기존 크론이 대시보드에 등록돼 있지 않으면 `script/vercel-build.mjs`가 쓰는 `config.json`에도 `crons`를 넣는다(10장 운영 확인 15). Vercel Schedules는 베타라 2A는 `crons`를 쓰고, 옮길 때 같은 경로를 쓴다. [기존 크론](../../vercel.json) · [크론 인증](../../server/erp/routes.ts)
- **겹침 막기.** 구독 크론은 트랜잭션 풀러에서 사용할 수 있는 만료 시각이 있는 잠금 행(`erp_job_leases`, 키 `erp-subscriptions/sync`)을 사용한다. 실행마다 새로운 UUID로 빈 키 또는 DB 시각 기준 만료된 행을 획득한다. 유효한 잠금이 있거나 ④ SQL 적용 전이면 이번 회차를 건너뛴다. 계약마다 일반 풀에서 트랜잭션을 커밋하고 끝나면 자신이 보유한 행만 지운다. 실행이 중단되거나 해제가 실패해도 획득 후 15분이 지나면 다음 실행이 이어받는다. 두 번 연속 실패한 계약은 대표에게 확인 할 일을 남긴다. 중복은 최종적으로 `(contract_id, supply_month)` 고유 키가 막는다. 직원의 ‘초안 만들기’ 버튼은 실행 잠금 없이 계약 행 잠금과 같은 고유 키로 처리한다. Slack DM 같은 외부 호출은 커밋 뒤에 한다.
- **따라잡기.** ‘오늘 해당하는 달’만 보지 않는다. 누락 월 중 마감 전이고 서명·활성화 조건을 충족하는 최근 달부터 최대 3개월을 처리한다. 나머지 누락 월은 기간과 건수를 적어 대표의 대조 할 일 한 건에 모은다.
- **날짜.** ‘오늘’과 공급월은 서울 날짜로 구한다(`Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' })` 또는 SQL `now() AT TIME ZONE 'Asia/Seoul'`). 함수는 UTC로 돌고 수동 실행은 다른 시각에 일어날 수 있다. 공급월은 달력 월 1일이라 청구 생성에는 월말 문제가 없다. 계약 기간·갱신 종료일·만료 알림일은 민법 제157조·제160조로 계산한다. 계약은 시작일 0시부터라 첫날을 넣는다. 종료일은 기준일(서명한 시작일)에서 k개월 뒤 같은 날의 전날이고, 그 달에 같은 날이 없으면 그 달 말일이다. 매번 기준일에서 계산하고 앞 결과에 한 달씩 더하지 않는다(1/31 → 2/28 → 3/28로 밀림). 예: 2027-01-15 시작 1개월은 2027-02-14, 2027-01-31 시작은 2027-02-28, 2028-01-31 시작은 2028-02-29 종료다. 새 패키지 없이 설치된 `date-fns` 3.6.0 또는 Postgres 날짜 연산으로 만든다.

자동 작업은 `status=draft`까지만 생성한다. 청구 초안에는 공급월·작성일·업종·`taxType`·`lineItems`·거래처/현장·계약 출처가 표시된다. 담당자가 1B에서 사업자·계산서 수신처·증빙을 보완하고 승인을 요청한다. 2A 잡은 `createAndRequest`, `approve`, 볼타 동기화, 입금 짝 맞추기를 호출하지 않는다. 수납·미수 집계에는 1C 기준을 그대로 적용한다. [1B 청구 생성](../../server/erp/billing-service.ts) · [동일 트랜잭션에 업무와 확정 이력 저장](../../server/erp/mcp/write-store.ts) · [1C 수납 기준](../../server/erp/payment-rules.ts)

## 5. 설정 › 연결된 드라이브

| 동작 | 계정과 파일 처리 |
|---|---|
| 계정 추가 | 직원은 본인 ERP 세션에서 Google 계정을 하나씩 선택해 여러 개 연결한다. 계정별 별칭(‘회사 공용’, ‘대표 개인’, ‘박근수 업무’)과 Google의 안정적인 계정 식별자를 보존한다. 개인 연결은 본인만, 공용 폴더는 owner가 사용 범위를 지정한다. 직원은 팀에 허용된 폴더로 ERP 문서를 저장할 수 있다. 다른 직원의 Picker 토큰·전체 파일 목록에 접근하지 않는다. |
| OAuth | 웹 서버 흐름. 인가 요청은 `scope=openid email https://www.googleapis.com/auth/drive.file`, `access_type=offline`, `prompt=select_account consent`, `include_granted_scopes=true`, 서버가 검증하는 일회용 `state`(ERP 직원·세션·만료에 묶음), 등록한 정확한 HTTPS 콜백 `https://simda.kr/api/erp/drive/callback`을 쓴다. `drive.file`만으로는 어느 계정인지 알 수 없어 `openid email`을 같이 받는다. `select_account`로 매번 계정을 고르게 하고, `consent`로 이미 동의한 계정도 갱신 토큰을 다시 받는다. 코드 교환은 서버에서 한다. 토큰 응답의 ID 토큰은 구글 토큰 엔드포인트에서 HTTPS로 직접 받았으므로 서명 검증 라이브러리 없이 읽고, `sub`를 계정 식별자로, `email`을 표시용으로 저장한다. PKCE(S256)를 붙이고, 구글이 웹 클라이언트의 `code_verifier`를 거절하면 빼고 `state`와 클라이언트 시크릿으로 간다(10장 운영 확인 8). 재연결 시 같은 `sub`·직원을 확인하고 기존 행의 토큰을 교체한다(직원·계정당 한 행이라 계정·클라이언트당 갱신 토큰 100개 한도에 닿지 않는다). 갱신 토큰이 생략되면 유효한 기존 토큰을 보존한다. |
| 비밀 보관 | 갱신 토큰은 연결마다 AES-256-GCM으로 암호화한다. 무작위 96비트 IV를 암호화마다 새로 만들고 인증 태그·키 버전과 함께 저장한다. AAD로 연결 ID·직원·계정 ID를 결합한다. 256비트 키는 서버 환경 변수에만 두며 키 교체 때 기존 키 버전을 읽어 순차 재암호화한다. 브라우저와 로그에는 갱신 토큰·인증 코드·키를 보내지 않는다. Picker가 요구하는 짧은 수명의 액세스 토큰만 현재 연결 소유자에게 `no-store`로 전달하고 메모리에 둔다. 다른 직원에게 같은 계정 토큰을 대여하지 않는다. |
| 파일 붙이기 | 대상 ERP 상세 → ‘드라이브 파일 붙이기’ → 내 계정 배지 확인 → Picker에서 파일 선택. 서버가 **같은 연결의** Drive API로 파일 ID를 다시 조회해 휴지통 여부·종류·권한·공식 열기 링크를 확인한다. ERP에는 계정 ID·파일 ID·이름·MIME·검증한 링크와 대상만 저장한다. 다른 계정 파일 ID 바꿔치기는 실패한다. 파일을 붙일 수 있는 대상과 조회 권한은 ERP가 검사하고 Google에서 열 때의 권한은 Google이 검사한다. 임의 공유·‘링크가 있는 모든 사용자’ 허용은 수행하지 않는다. |
| 자동 저장 | 기본은 그 계정의 ‘심다 ERP’ 폴더(아래 표)다. 다른 폴더는 그 계정의 Picker에서 고르고 실제 폴더·쓰기 권한을 확인한다. 견적 원본과 완료본은 각각 문서 ID·SHA-256·고른 연결/폴더로 저장 예약한다. 미리 할당한 Drive 파일 ID를 먼저 영속화하고 **같은 ID**로 생성/대조한다. 연결 오류 뒤에는 ID·부모 폴더·원본 표식/해시·실제 바이트를 확인한 뒤 저장 완료 처리한다. 같은 이름의 기존 파일을 덮어쓰지 않는다. 검증 실패는 ‘사본 확인 필요’, ERP에서 완료본을 계속 내려받을 수 있다. |
| 연결 해제·실패 | 해제 즉시 로컬 사용을 막고 예약 작업을 멈춘다. Google 권한 폐기 결과를 구분해 표시하고 로컬 갱신 비밀을 지운다. 폐기 실패 시 Google 계정의 접근권한 삭제 안내를 제공한다. 직원 비활성·동의 철회·`invalid_grant`는 ‘재연결 필요’, 삭제된 폴더/권한 부족은 ‘폴더 다시 선택’이다. 429·5xx와 403 속도 제한, 업로드 전 연결 실패는 지연 재시도한다. 해제 뒤 ERP 원본·첨부 이력·Google의 기존 파일은 보존한다. 다른 계정/폴더로 백필하려면 owner가 대상 사본과 범위를 다시 고른다. |

저장 위치 미지정 또는 Google 설정 미완료 상태에서는 ‘드라이브 저장 꺼짐’과 ERP 다운로드를 보여 준다. 개인/회사 계정의 ‘내 드라이브’ 폴더 두 곳으로 기본 인수를 진행한다. 계정 전체 탐색 권한은 요구하지 않는다.

| 정한 값 | 결정 |
|---|---|
| 동의 화면·게시 | 사용자 유형 **외부(External)**, 범위는 위 세 개만 넣는다. 셋 다 비민감 범위라 앱 검증 없이 게시할 수 있다. 개발 중에는 테스트 상태로 테스트 사용자를 넣고, ⑤ 인수 전에 **프로덕션으로 게시**한다. 테스트 상태에서 `drive.file`이 든 갱신 토큰은 동의 7일 뒤 만료되므로, 게시 뒤 테스트 중 연결은 다시 연결한다. 내부(Internal)는 Workspace 조직 계정만 되고 simda.kr 메일은 카페24라 쓸 수 없다. 개인(Personal)은 계정 하나만이라 여러 계정 목적에 맞지 않는다. |
| 토큰 수명 | 권한 회수, 6개월 미사용, 계정·클라이언트당 100개 초과, 관리자 정책(`admin_policy_enforced`)으로 만료된다. 갱신이 `invalid_grant`면 ‘재연결 필요’로 바꾼다. 6개월 미사용을 막는 유지 호출은 하지 않는다. 만료돼도 ERP 원본은 그대로다. |
| Picker | `https://apis.google.com/js/api.js`를 읽어 `gapi.load('picker')`를 쓴다. 서버가 토큰을 주므로 GIS 스크립트는 쓰지 않는다. `setOAuthToken`에는 서버가 그 연결의 갱신 토큰으로 받은 1시간짜리 액세스 토큰(연결 소유 직원에게만 `no-store`), `setDeveloperKey`에는 브라우저 공개 API 키, `setAppId`에는 클라우드 **프로젝트 번호**(ID 아님)를 넣는다. API 키는 HTTP 리퍼러 `https://simda.kr/*`·`https://docs.google.com/*`와 API 제한(Google Picker API·Google Drive API)을 건다. `docs.google.com/*`가 빠지면 “API developer key is invalid”가 뜬다. 파일은 `DocsView`, 폴더는 `setIncludeFolders(true)`·`setSelectFolderEnabled(true)`로 고른다. Picker는 `docs.google.com` iframe이라 ERP 화면에 CSP를 둘 때는 `script-src`·`frame-src`에 구글 도메인을 연다(지금 ERP 화면에는 전역 CSP가 없다). |
| 저장 폴더 | 연결할 때 앱이 그 계정에 ‘심다 ERP’ 폴더를 만들어 기본 저장 폴더로 쓴다. `drive.file`에서 확실히 되는 방식이다. Picker로 다른 폴더를 고르는 선택도 같은 묶음에서 만들되, 고른 폴더에 새 파일 생성이 운영 확인 9에서 실패하면 그 선택을 닫고 ‘심다 ERP’ 폴더만 쓴다. Picker로 고른 폴더 **안의 기존 파일**은 읽을 수 없다(폴더 객체만 접근이 생긴다). |
| 공유 드라이브 | Drive 요청마다 `supportsAllDrives=true`를 붙여 Picker로 고른 공유 드라이브 폴더에도 저장한다. 공유 드라이브 전체 탐색은 하지 않는다. `drive.readonly`·`drive`는 제한 범위라 요청하지 않는다. |
| REST 호출 | `googleapis`(압축 해제 246MB)와 `@googleapis/drive`는 넣지 않고 Node 24 `fetch`로 직접 부른다. 인가 `https://accounts.google.com/o/oauth2/v2/auth`, 토큰 교환·갱신 `POST https://oauth2.googleapis.com/token`, 해제 `POST https://oauth2.googleapis.com/revoke`, 파일 ID 할당 `GET https://www.googleapis.com/drive/v3/files/generateIds?count=1`, 폴더 만들기 `POST https://www.googleapis.com/drive/v3/files`(`mimeType: application/vnd.google-apps.folder`), 올리기 `POST https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,parents,webViewLink,sha256Checksum`. 올리기 메타데이터에 할당한 `id`를 넣는다. 멀티파트 업로드는 5MB 이하용이고 PDF 상한 4MiB 안이다. 저장 확인은 응답의 `sha256Checksum`을 원장 SHA-256과 대조하고, 값이 없으면 내려받아 해시한다. |
| 환경 변수 | `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `GOOGLE_PICKER_API_KEY`, `GOOGLE_CLOUD_PROJECT_NUMBER`, `ERP_DRIVE_TOKEN_KEYS`(`버전:base64 32바이트` 쉼표 목록, 맨 앞이 현재 키). 하나라도 없으면 ‘드라이브 연결 꺼짐’이다. |

첨부 목록과 보관 이력은 해당 ERP 기록을 조회할 수 있는 직원에게 보인다. 개인 연결을 해제한 뒤에도 목록에 남으며 실제 파일을 열 수 있는지는 Google이 결정한다. 붙인 직원과 대표는 첨부를 보관할 수 있다. 거래처·현장은 활성 직원, 기회는 담당·대표, 견적은 담당자의 수정 가능한 최신 초안 또는 대표, 계약은 계약 담당·대표가 붙인다.

공개 서명 송달은 서명 완료본 사본 한 건만 예약하고 204로 응답한다. 완료 메일은 응답 뒤 송달하고 미처리 건은 기존 서명 유지 크론이 이어받는다. 기존 크론과 직원 저장 요청은 ④에서 만든 표의 같은 잠금 행(`erp-drive-copies`)을 사용한다. 이 행은 DB 시각으로 15분 뒤 만료되며 트랜잭션 풀러에서도 한 번에 한 실행만 사본 저장을 진행한다. Google 통신 전후에 권한과 저장 위치를 재검사하고 파일 ID와 결과를 짧은 트랜잭션으로 기록한다. 업로드 접수 불명은 같은 ID로 조회한다. 원격 파일이 없으면 잠시 뒤 같은 ID로 다시 생성하며 여섯 번 실패하면 사본 확인이 필요하다. 속도 제한은 지연 재시도하고 용량 부족은 해당 사본에 표시한다. 다른 폴더를 고르다 실패해도 이전 폴더 예약은 계속 처리한다.

Picker의 Google 스크립트는 SPA 번들·다른 화면에서 분리한다. Picker 페이지는 같은 출처에서만 프레임으로 열 수 있다. 같은 출처라 스크립트가 부모 DOM과 직원 세션 쿠키를 사용하는 ERP 요청에 접근할 수 있다. 이 위험을 수용한다. 실 Picker 최소 크기는 566×350이며, 360px 폰의 잘림·선택 완료 여부는 운영 확인 10에서 실기기로 확인한다.

## 6. 공통 화면·API·슬랙·MCP

기존 `WorkspaceShell`의 CRM·견적/서명 메뉴를 열고 `ErpList`의 필터·목록, `RecordPage`의 상태·연결 버튼·활동 패턴, `ErpForm`의 거래처/현장 입력, `Billing`의 승인함/청구 상세와 `navigation`의 복귀 경로를 재사용한다. 견적 편집은 반복 품목 표를 추가한다. 기회 → 견적 N건 → 판 이력 → 계약·구독 → 청구 N건을 양방향으로 연다. 목록으로 돌아가면 필터와 선택한 단계가 복원된다. 빈 상태와 조회 실패를 구분하며 폰 360px·PC·키보드로 같은 작업을 마칠 수 있어야 한다. [ERP 셸](../../client/src/erp/WorkspaceShell.tsx) · [목록](../../client/src/erp/ErpList.tsx) · [상세](../../client/src/erp/RecordPage.tsx) · [입력](../../client/src/erp/ErpForm.tsx) · [청구·승인](../../client/src/erp/Billing.tsx) · [탐색](../../client/src/erp/navigation.tsx)

| 제안 경로·대상 | 권한과 계약 |
|---|---|
| `/api/erp/opportunities`, `/:id/stage`, `/tasks`, `/tasks/today`, `/tasks/:id/complete` | `requireErp`를 통과한 활성 직원. 조회·입력·배정·완료, 날짜·담당·단계 필터. 공개 홈페이지 응답에는 기회 ID와 직원 정보를 섞지 않는다. |
| `/api/erp/quotes`, `/:id/revisions`, `/quote-revisions/:id/pdf`, `…/request-approval`, `/approvals/:id/approve` 또는 `…/reject` | 직원은 작성·검토·발송 승인 요청, 지정 owner는 ERP 또는 지정 슬랙 DM에서 결정한다. 발송 서비스는 요청한 판·수신처·방식·해시와 결재 소비 여부를 검사한다. 재발송에도 같은 규칙을 적용한다. |
| `/sign`, `/api/erp/sign/{open,document,submit,decline,receipt}` | 직원 라우터와 분리한 최소 공개 라우터. 각 POST는 해당 초대/용도에만 유효, 문서도 서명 세션으로 확인한다. 공개 서명 라우트를 기존 ERP 직원 인증 예외 와일드카드에 넣지 않는다. 일반 50MB 파서 전에 전용 JSON 제한(초기 256KiB)·메서드·Content-Type·오류 가림 적용. [파서](../../server/body-parsers.ts) · [ERP 인증](../../server/erp/auth.ts) |
| `/api/erp/contracts`, `/:id/bill-drafts`, `/:id/end`, `/drive/connections`, `/drive/files` | 직원은 권한 있는 계약·초안·첨부, owner는 해지·기존 청구 대조·공용 저장 대상 변경. OAuth·Picker는 현재 연결 소유자. 공개 서명 세션·MCP 토큰으로 내부 경로를 호출할 수 없다. |
| 목록 ‘CSV 내보내기’ | 2A 기회·견적·계약·구독과 할 일 목록에 공통 동작. 서버가 동일 권한·검색·필터·정렬을 다시 적용해 페이지 전체를 스트리밍한다. UTF-8 BOM·원 단위 수·KST 날짜·열 이름, 쉼표/따옴표/줄바꿈 인용과 수식 접두(공백·탭 뒤 `= + - @` 포함) 무력화. 화면용 필드 허용 목록을 쓰고 연락처·전자서명 증거·토큰·미리보기 링크는 제외한다. Excel·Sheets에서 열 수 있다. |

**활동 기록.** 만들기·단계 변경·할 일 완료·판 고정·승인/자기승인·발송 결과·열람·거절·서명·구독/갱신·청구 연결·내보내기에 실제 직원 또는 시스템, 시간, 관련 ID·판·가린 변경값을 남긴다. 같은 업무 트랜잭션에 저장한다. 원문 증거는 별도 제한 자료다. 제목/메모/사유를 `cleanErpText`로 정규화한 뒤 `safeNote` 등 목적별 검사, 활동·봇·MCP 응답에는 `publicLabel/publicText` 가림을 적용한다. 이전에 저장된 자유문자에도 출력 시 같은 가림을 거친다. [공통 저장소·활동](../../server/erp/store.ts) · [입력/출력 검사](../../shared/erp-validation.ts)

| 표면 | 읽기·쓰기 범위 |
|---|---|
| Slack 직원 DM | 연결된 직원만 `find_opportunities`, `find_quotes`로 거래처 표시명·단계·담당·기한·번호·판·금액을 본다. 허용된 비공개 업무 대화에 한정하고 일반 채널·AI 대체 경로에는 내보내지 않는다. 기회/할 일·견적 초안 쓰기는 직원·팀·DM·기한·대상 버전에 묶인 미리보기의 **확인 버튼**으로 저장한다. 서명 진행은 견적 조회로 확인한다. 대표는 기존 결재 전용 DM 버튼으로 승인·반려한다. 갱신 알림은 권한 있는 담당자 DM, 실패 시 ERP 오늘에서 확인한다. |
| Claude MCP | 같은 읽기 서비스를 사용하고 직원/연결 권한·범위·가림·호출 한도·최대 20행을 유지한다. 기회·할 일·견적 초안은 **미리보기 → 5분 유효 ERP 링크 → 본인 ERP 세션에서 확인 POST** 뒤에만 업무가 저장된다. 요청 키·대상 버전·확정 지문·현재 역할을 재검사한다. 신규 영업 데이터/도구 범위를 추가하는 연결은 재동의 후 연다. 구 연결·구 티켓은 원래 범위만 쓴다. 모델에는 서명 URL·이메일·도장·PDF·첨부 링크·거절 사유 원문을 제공하지 않는다. |
| 동시 요청 | 같은 직원/요청 키와 같은 입력은 기존 결과, 다른 입력은 409. 보관된 대상·버전 충돌·회수된 연결을 거부한다. Slack/MCP 모두 승인 결정·수동 전달 링크 발급·서명 대행·청구 발행 도구를 등록하지 않는다. 지정 승인자 DM의 기존 결재 버튼은 청구·출금·견적 발송에 적용한다. |

도구명 등록과 함께 입력 스키마·권한 있는 목록 노출·공통 읽기 결과·쓰기 영수증의 허용 도구 CHECK·MCP 활동 CHECK(erp_activity_mcp_fields)·연결/토큰 동의 범위 CHECK·확정 화면을 같은 묶음에서 확장한다. [Slack 도구](../../server/slack/erp-tools.ts) · [공용 읽기](../../server/erp/tool-reads.ts) · [MCP 쓰기 입력](../../server/erp/mcp/write-input.ts) · [ERP 확정](../../server/erp/mcp/confirm.ts) · [기존 범위·영수증 제약](PHASE1BP-B.sql)

## 7. 작업 묶음·테스트·완료 조건

각 묶음은 자기 SQL과 서버·화면을 함께 배포할 수 있다. 앞 묶음이 제공하는 기능은 다음 묶음이나 외부 준비 없이 계속 쓴다. DB → 새 종류를 읽는 서버/봇 → 해당 메뉴·쓰기 순으로 연다. 중단 시 신규 진입/잡부터 닫고, 이미 승인한 요청·체결 계약·미처리 송달은 원장에서 이어서 처리한다. 표나 과거 증거를 되돌려 지우지 않는다.

| 순서·운영 SQL(예정) | 배포 뒤 쓸 수 있는 기능 | 해당 묶음의 인수·회귀 시험 |
|---|---|---|
| ① CRM·칸반·오늘 — `docs/erp/PHASE2A-01.sql` | 수동 기회·예약/B2B 자동 접수, 거래처 간편 연결, 할 일·CSV, 영업 조회/기회 쓰기. | 공개 폼 2종 원본 저장·기존 확인 메일 유지, CRM 일시 실패 후 재실행 1건, 동명이인·보관·이름 없는 접수, 드래그/키보드/폰 탭, 불법 단계 이동·동시 이동 409, KST 어제/오늘·담당 변경, CSV 필터·수식/개행·권한, 가린 Slack/MCP 조회 및 잘못된 사용자 확인 차단. |
| ② 견적·PDF — `docs/erp/PHASE2A-02.sql` | 판 작성·미리보기·ERP 다운로드·원본 고정, 서식/선택 직인, 견적 생성·조회·수정·보관. `pdfkit` 0.21.0·`pdf-lib` 1.17.1, Pretendard TTF 2개와 `OFL.txt`, 빌드 스크립트 세 곳 변경(2장)을 같이 배포한다. 발송 메뉴는 ③에 연다. | 한글 글꼴 포함·텍스트 추출·다쪽 표/직인 없음·모바일 열람, 미리보기와 보관 원본 해시 일치, 수량×단가/줄 할인·면세 NULL·줄별 반올림·상한·1~16줄, 동시 번호/판 발급, 동결 뒤 수정 금지·새 판 생성, 다른 거래처 현장 차단. `doc.table()` 미사용, `pdftoppm` 그림 검수(드문 글자 `똠 뷁 햏`, 20자 이상 상호 줄바꿈, 머리글 반복·쪽 번호), `api.func` 번들을 다른 폴더에서 불러 PDF 생성(배너·`data.trie`·글꼴 누락 회귀), 60행 표 1초 이내, 최종 증명 쪽 포함 4MiB 이하. |
| ③ 결재·전자서명 — `docs/erp/PHASE2A-03.sql` | (선행: `nodemailer` 10.6.3 단독 배포와 카페24 시험 1통) ERP 승인함, 수동 또는 SMTP 전달, 고객 서명/거절·완료본·계약과 양쪽 메일. Drive 없는 구성도 서명 가능. | member/타인 결정 거절·자기승인 재확인+사유, 구 청구/예치금·구 MCP 티켓 회귀, 2A 봇 직접 발송/결정 차단, 구판 링크·재발송·만료 경계, 링크 프리뷰 GET, 서명과 거절/재발송 동시성, 원본·완료 해시 변조 검출, 메일 접수 유실/한쪽 실패·중복 방지, 속도·본문 제한·로그/리퍼러 무노출. 그린 서명·타자 서명 각각 완료본 그림 확인, 증명 12항목, `/sign` 셸 헤더·CSP, 채널톡·외부 글꼴 미로딩, 카카오톡·Slack 미리보기와 메일 스캐너 GET 뒤 열람 0건, 요청 메일 첨부 0개·완료 메일 첨부 1개, nodemailer 10 `ENOAUTH` 처리. |
| ④ 구독·단건 청구 — `docs/erp/PHASE2A-04.sql` | 기존 서명 계약까지 활성화, 월 청구/단건을 같은 1B 초안에 연결, 갱신·만료 할 일과 Slack 알림. 별도 크론 항목(4장)을 같이 배포한다. | 1월 말·윤년·월중 시작/종료·새벽 KST, ③만 쓰던 기간 따라잡기·기존 수기 청구 대조, 크론 두 개와 직원 버튼 경합·커밋 실패·취소 후 재생성 차단, 담당 비활성·계약 교체·갱신/해지, 월정액/단건 초안과 PDF 세액 일치, 자동 승인·볼타 호출 0회, 1C 미수 집계 회귀. 동시 실행 시 만료 시각이 있는 잠금 행으로 한 실행만 진행, 3개월 넘는 누락은 대조 필요, 민법 제160조 종료일(1/15→2/14, 1/31→2/28, 윤년 2/29), 실행 시각과 무관한 서울 날짜. |
| ⑤ 드라이브 — `docs/erp/PHASE2A-05.sql` | 두 계정 개별 연결, Picker 첨부, 계정/폴더 지정 저장, 해제·재연결·사본 대조. 인수 전 Google 동의 화면을 프로덕션으로 게시한다. | 회사·개인 계정 바꾸기/동일 계정 재연결, OAuth state 재생·다른 직원 계정/파일 주입 차단, 키 교체·GCM 태그 오류·갱신 토큰 누락/철회, 폴더 이동·휴지통·403·429·업로드 응답 유실, 연결 해제 후 원본 접근, Google 미설정 시 ①~④ 정상. ID 토큰 `sub` 없는 응답 거부, `invalid_grant` 뒤 ‘재연결 필요’, 공유 드라이브 폴더 저장, `sha256Checksum` 대조. |

**① 칸반 구현 방식(1장·① 범위 그대로).** 끌기 라이브러리를 넣지 않는다. 모든 카드에 허용된 다음 단계만 나열하는 **‘단계 이동’ 선택**(새 의존성 없는 버튼 메뉴, 또는 설치된 `@radix-ui/react-select`)을 두고 폰·키보드·화면 낭독기는 이것으로 옮긴다. WCAG 2.2 성공 기준 2.5.7(끌기 동작)이 요구하는 단일 포인터 대안이 이 선택이다. PC는 HTML 끌어 놓기(`draggable`, `dragstart`/`dragover`/`drop`)로 열 사이만 옮기고, 놓으면 선택과 같은 단계 이동 API를 부른다. 단계 안 순서는 다음 할 일 날짜·수정 시각으로 정렬한다. 같은 열 안 순서를 사람이 정해야 할 때만 `@dnd-kit/core` 6.3.1과 `@dnd-kit/sortable` 10.0.0을 넣는다.

**최종 인수 예시.** 테스트 거래처에서 박근수가 낸 월관리 300,000원(공급가, 과세) 견적을 대표가 승인한다. 고객 역할이 폰으로 서명한 후 양쪽 받은편지함의 PDF와 지정 계정 폴더 파일을 다시 내려받아 ERP 완료본 해시와 대조한다. 다음 해당 공급월의 초안은 공급가 300,000원·세액 30,000원·합계 330,000원 **1건**, 발행 시도 0건이다. 별도의 단건·면세 시공 사례로 실제 공급일 확인과 세액 NULL도 검증한다. 이 항목은 구현 뒤 수행할 인수 시험이다.

## 8. 데이터 관계·보관과 복구

| 자료 | 원본과 권한 |
|---|---|
| 기회·할 일 | 기회에 거래처/현장을 선택 연결한다. 할 일은 대상 종류·ID, 수행 직원·기한·내용·완료 시각을 가진다. 다형 대상은 등록된 종류만 해석하고 생성/조회 때 원본 존재·권한을 다시 검사한다. 보관된 대상의 미완료 할 일은 기본 ‘오늘’에서 제외한다. 활성 기회에서는 가장 이른 미완료 할 일이 ‘다음’이다. 거래처·기회·견적은 `archived_at`으로 보관/복원한다. 진행 중인 초대는 보관과 동시에 철회하고 기체결 계약·청구는 계속 조회한다. |
| 견적·판·문서 | 기회 1:N 견적, 견적 1:N 판. 판의 JSON에 품목·할인 후 금액·월/단건·세액·정기 조건·고객/회사 수신처·서식 판·동의 문안을 버전과 함께 고정한다. 스냅숏에서 판을 읽어 과거 계약이 최신 회사 정보/서식으로 재해석되지 않게 한다. 원본과 완료본은 각각 한 번만 기록한다. |
| 결재·초대·증거·계약 | 판 FK가 있는 공통 승인 → 승인당 초대 하나 → 완료 증거와 계약 하나. 같은 견적의 서로 다른 판이 동시에 계약으로 채택될 수 없다. 고객 이름·동의·IP/기기 등 증명 원문은 제한된 증거 표와 완료본에 둔다. 직원 일반 목록에는 열람 횟수·마지막 열람시각·결정만 표시한다. |
| 계약·청구·방문 | 정기 계약의 공급월 → 출처 행 → 기존 `erp_bills.id`. 단건은 계약당 한 건. 2A가 추가한 출처 행이 없던 과거 청구는 종전 의미를 유지한다. `erp_clients.monthly_fee`의 변경도 서명 조건에 소급하지 않는다. 이후 방문에서 계약·현장을 FK로 참조한다. |
| 메일·드라이브 | 송달 결과는 수신 역할·대상 문서별, Drive 사본은 문서·연결·폴더별로 남긴다. 메일 본문·토큰 원문을 작업 큐/로그에 넣지 않는다. Drive 파일 오삭제·클라우드 계정 해제 때도 ERP 원본을 회수할 수 있다. |

문서 보관함은 활성 ERP 직원 중 해당 업무를 볼 수 있는 사람에게만 제공하고, 서명 IP·기기 별도 조회/내보내기는 owner에게 한정해 조회 활동을 남긴다. 증거가 포함된 완료본은 계약 당사자와 업무상 지정된 직원만 받는다. 활동에는 문서 ID·판·해시·행위자·시각만 남기고 토큰·IP·서명 그림을 복제하지 않는다. 대표는 누락/실패 목록에서 발송·드라이브·월 청구를 각각 대조한다. ERP 비공개 원본과 증거를 함께 백업하고, 복구본의 SHA-256과 연결을 검증한 뒤 접근을 재개한다. 보관 버튼은 계약·청구·증거를 삭제하지 않는다. 법정 보존·접근 기록·개인정보 파기 시점은 확정된 목적·항목별 정책으로 별도 집행하고 보존 근거 없는 IP/기기 무기한 보관을 기본값으로 두지 않는다.

## 9. 운영 DB 변경 SQL 초안과 반영 규칙

다음은 묶음별 핵심 열·관계·고유 키를 검토하기 위한 SQL이다. 운영 파일은 구현 단계에서 같은 번호로 작성한다. 각 파일은 1A 9장처럼 `simda` 프로젝트·`simda_app` 역할, `BEGIN`/검사/`COMMIT`으로 감싼다. Drizzle 선언에서 `npx drizzle-kit export --dialect postgresql --schema shared/erp-schema.ts` 차이를 대조한다. 기존 행을 일괄 변경하거나 타입/기존 FK를 없애지 않는다. 종류 허용 CHECK만 기존 조건을 포함한 새 제약을 검증한 뒤 같은 트랜잭션에서 교체한다. 사용자 확인 뒤 운영자가 반영한다. `drizzle-kit push`·`apply_migration`을 사용하지 않는다. [1A 9장](PHASE1A-DESIGN.md) · [실제 1C 결재 확장과 권한 검사](PHASE1C-04.sql)

### ① 기회·공통 할 일

```sql
CREATE TABLE public.erp_opportunities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), title text NOT NULL,
  client_id uuid REFERENCES public.erp_clients(id), site_id uuid,
  source text NOT NULL CHECK (source IN ('booking','b2b','phone','referral','email','other')), source_id text,
  contact_name text, contact_email text, contact_phone text,
  stage text NOT NULL DEFAULT 'inquiry' CHECK (stage IN ('inquiry','consult','sent','signed','lost')),
  expected_won bigint CHECK (expected_won BETWEEN 0 AND 9007199254740991),
  assigned_to uuid NOT NULL REFERENCES public.erp_staff(id), lost_reason text,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), archived_at timestamptz,
  UNIQUE (source, source_id), CHECK ((source IN ('booking','b2b')) = (source_id IS NOT NULL)),
  CHECK (site_id IS NULL OR client_id IS NOT NULL),
  FOREIGN KEY (site_id, client_id) REFERENCES public.erp_sites(id, client_id)
);
CREATE INDEX erp_opportunity_board ON public.erp_opportunities(stage, assigned_to, updated_at, id)
  WHERE archived_at IS NULL;
CREATE TABLE public.erp_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), entity text NOT NULL, entity_id uuid NOT NULL,
  assigned_to uuid NOT NULL REFERENCES public.erp_staff(id), due_on date NOT NULL, body text NOT NULL,
  event_key text UNIQUE, version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz, completed_by uuid REFERENCES public.erp_staff(id),
  archived_at timestamptz, CHECK ((completed_at IS NULL) = (completed_by IS NULL))
);
CREATE INDEX erp_tasks_today ON public.erp_tasks(assigned_to, due_on, id)
  WHERE completed_at IS NULL AND archived_at IS NULL;
```

원접수 ID는 홈페이지의 varchar 키와 같은 문자열이다. `event_key`는 만료·재배정 등 같은 시스템 할 일이 한 번만 생기게 한다. 공통 활동의 entity/action, 업무 대상 허용 목록, MCP 동의 범위·활동 도구명·쓰기 영수증에 새 도구를 묶음별로 추가한다. ① 기회·할 일 쓰기는 `create_opportunity`, `schedule_activity`, ② 견적 초안은 `create_quote_draft`, ③ 서명 진행은 `find_quotes` 응답으로 조회한다. 발송 승인 요청은 ERP에서 접수한다. 조회의 신규 동의 범위는 ① `erp:crm:read`, ② `erp:quotes:read`, ④ `erp:subscriptions:read`다. ④의 `find_subscriptions`는 구독 조회에 동의한 연결에서 사용한다. 해당 영역 쓰기는 그 범위와 기존 `erp:request`를 모두 요구한다. 기존 토큰·연결의 scopes 값은 그대로 유지한다.

### ② 견적·불변 판과 PDF

```sql
CREATE SEQUENCE public.erp_quote_number_seq;
CREATE TABLE public.erp_quotes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), quote_no text NOT NULL UNIQUE,
  opportunity_id uuid NOT NULL REFERENCES public.erp_opportunities(id),
  created_by uuid NOT NULL REFERENCES public.erp_staff(id), created_at timestamptz NOT NULL DEFAULT now(), archived_at timestamptz
);
CREATE TABLE public.erp_quote_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), quote_id uuid NOT NULL REFERENCES public.erp_quotes(id),
  revision integer NOT NULL CHECK (revision > 0), content_version integer NOT NULL DEFAULT 1,
  client_id uuid NOT NULL REFERENCES public.erp_clients(id), site_id uuid,
  valid_until date NOT NULL, terms jsonb NOT NULL CHECK (jsonb_typeof(terms)='object'),
  created_at timestamptz NOT NULL DEFAULT now(), frozen_at timestamptz,
  UNIQUE (quote_id, revision), UNIQUE (id, quote_id),
  FOREIGN KEY (site_id, client_id) REFERENCES public.erp_sites(id, client_id)
);
CREATE UNIQUE INDEX erp_quote_one_draft ON public.erp_quote_revisions(quote_id) WHERE frozen_at IS NULL;
CREATE TABLE public.erp_quote_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), revision_id uuid NOT NULL REFERENCES public.erp_quote_revisions(id),
  kind text NOT NULL CHECK (kind IN ('original','signed')), pdf bytea NOT NULL CHECK (octet_length(pdf) BETWEEN 1 AND 4194304),
  sha256_sum bytea GENERATED ALWAYS AS (sha256(pdf)) STORED,
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(revision_id, kind)
);
```

`terms`의 저장 계약은 `schemaVersion, title, industry, taxType, lines[{name,unit,quantity,unitSupply,discount,supplyAmount}], supply,tax,total, serviceKind, serviceTerms, recipient, companyRecipient, templateVersion, sealVersion?, consentVersion`이다. 정기 조건에는 `startOn,endOn,visitCycle,autoRenew,renewMonths,noticeDays,partialMonthRule`을 넣는다. 저장 시 합계를 재계산하고, 기회·판의 거래처 일치와 소속 현장을 검사한다. 견적번호 시퀀스와 판 번호는 각각 `nextval`과 견적 행 잠금으로 채번한다. 동결된 판이 있는 견적은 다른 거래처로 넘길 수 없다. 동결된 판과 파일의 UPDATE/DELETE를 막는 트리거를 두고 수정은 새 행으로 받는다. 예상 PDF가 4MiB를 넘으면 승인 전에 직인/글꼴/페이지 용량을 조정하도록 표시한다. 최종 증명 쪽 분량까지 포함해 시험한다. ②에서 견적 읽기·초안 작성 도구와 그 영수증 허용 목록을 연다.

### ③ 기존 결재 확장·서명·송달

```sql
ALTER TABLE public.erp_approvals
  ADD COLUMN quote_revision_id uuid REFERENCES public.erp_quote_revisions(id),
  ADD CONSTRAINT erp_approval_quote_pair UNIQUE(quote_revision_id, id),
  ADD CONSTRAINT erp_approval_request_v3 CHECK (
    num_nonnulls(bill_id,withdrawal_id,quote_revision_id)=1 AND
    ((kind='tax_invoice_issue' AND bill_id IS NOT NULL) OR
     (kind='payple_withdrawal' AND withdrawal_id IS NOT NULL) OR
     (kind='quote_send' AND quote_revision_id IS NOT NULL)) AND
    target_version>0 AND jsonb_typeof(snapshot)='object' AND snapshot_total BETWEEN 1 AND 9007199254740991
  ) NOT VALID;
ALTER TABLE public.erp_approvals VALIDATE CONSTRAINT erp_approval_request_v3;
ALTER TABLE public.erp_approvals DROP CONSTRAINT erp_approval_request_v2;
CREATE UNIQUE INDEX erp_quote_pending_approval ON public.erp_approvals(quote_revision_id)
  WHERE kind='quote_send' AND state IN ('pending','approved');
CREATE TABLE public.erp_sign_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), quote_id uuid NOT NULL, revision_id uuid NOT NULL,
  approval_id uuid NOT NULL UNIQUE, token_hash bytea UNIQUE CHECK (octet_length(token_hash)=32),
  expires_at timestamptz NOT NULL, state text NOT NULL
    CHECK (state IN ('preparing','open','signed','declined','expired','revoked')),
  created_at timestamptz NOT NULL DEFAULT now(), closed_at timestamptz, close_reason text,
  CHECK (state <> 'open' OR token_hash IS NOT NULL), UNIQUE(id, revision_id),
  FOREIGN KEY (revision_id, quote_id) REFERENCES public.erp_quote_revisions(id, quote_id),
  FOREIGN KEY (revision_id, approval_id) REFERENCES public.erp_approvals(quote_revision_id, id)
);
CREATE UNIQUE INDEX erp_quote_live_request ON public.erp_sign_requests(quote_id)
  WHERE state IN ('preparing','open');
CREATE TABLE public.erp_sign_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), request_id uuid NOT NULL REFERENCES public.erp_sign_requests(id),
  event text NOT NULL CHECK (event IN ('viewed','declined','expired','revoked','signed')),
  at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.erp_signature_evidence (
  request_id uuid PRIMARY KEY, revision_id uuid NOT NULL, signer_name text NOT NULL, signer_capacity text,
  signed_at timestamptz NOT NULL, trusted_ip inet, device text, consent_version text NOT NULL,
  consent_text text NOT NULL, signature_png bytea NOT NULL, original_hash bytea NOT NULL CHECK (octet_length(original_hash)=32),
  completed_hash bytea NOT NULL CHECK (octet_length(completed_hash)=32),
  FOREIGN KEY (request_id, revision_id) REFERENCES public.erp_sign_requests(id, revision_id)
);
CREATE TABLE public.erp_contracts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), quote_id uuid NOT NULL UNIQUE, revision_id uuid NOT NULL UNIQUE,
  request_id uuid NOT NULL UNIQUE REFERENCES public.erp_signature_evidence(request_id),
  client_id uuid NOT NULL REFERENCES public.erp_clients(id), site_id uuid, assigned_to uuid NOT NULL REFERENCES public.erp_staff(id),
  service_kind text NOT NULL CHECK (service_kind IN ('recurring','once')),
  replaces_id uuid REFERENCES public.erp_contracts(id), created_at timestamptz NOT NULL DEFAULT now(), archived_at timestamptz,
  FOREIGN KEY (request_id, revision_id) REFERENCES public.erp_sign_requests(id,revision_id),
  FOREIGN KEY (revision_id, quote_id) REFERENCES public.erp_quote_revisions(id,quote_id),
  FOREIGN KEY (site_id,client_id) REFERENCES public.erp_sites(id,client_id)
);
CREATE TABLE public.erp_quote_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), request_id uuid NOT NULL REFERENCES public.erp_sign_requests(id),
  purpose text NOT NULL CHECK (purpose IN ('invitation','signed_customer','signed_company')),
  mode text NOT NULL CHECK (mode IN ('smtp','manual')),
  state text NOT NULL CHECK (state IN ('off','pending','sending','accepted','manual_done','failed','review')),
  message_id text UNIQUE, attempts integer NOT NULL DEFAULT 0, claimed_at timestamptz,
  result_at timestamptz, error_class text, UNIQUE(request_id,purpose)
);
```

현행 청구·출금 대상 불변 트리거를 유지하고 `quote_revision_id`도 최초 요청 뒤 바꿀 수 없게 한다. 사용자 결정과 요청 스냅숏은 새 초대마다 새 승인 행으로 남긴다. 발송 작업이 멈췄을 때 `sending`의 임대가 끝나면 SMTP 접수 불명 여부를 먼저 판정한다. 안정적인 Message-ID로 발신 기록을 대조하되 SMTP 중복 제거를 가정하지 않는다. 명백한 미접수만 다시 시도하고 토큰 원문을 잃은 초대는 새 승인으로 재발급한다. 완료본 메일은 서명 시 고정한 주소·문서를 재사용한다. 원본/완료 해시와 사건·계약의 판/거래처 일치는 서명 트랜잭션 안에서 검사하고 증거 행·열람 이력·계약 원본 FK의 수정/삭제를 막는다. 속도 제한은 기존 DB 버킷 패턴에 서명 전용 키 영역과 별도 만료를 두며 원 IP를 속도 제한 키로 영구 저장하지 않는다.

### ④ 구독 기간·청구 출처

```sql
CREATE TABLE public.erp_job_leases (
  key text PRIMARY KEY, holder uuid NOT NULL, expires_at timestamptz NOT NULL
);
CREATE TABLE public.erp_subscription_terms (
  contract_id uuid PRIMARY KEY REFERENCES public.erp_contracts(id),
  start_on date NOT NULL, signed_end_on date NOT NULL, current_end_on date NOT NULL,
  monthly_total bigint NOT NULL CHECK (monthly_total BETWEEN 1 AND 9007199254740991),
  visit_cycle text NOT NULL, auto_renew boolean NOT NULL, renew_months integer,
  notice_days integer NOT NULL CHECK (notice_days>=0), partial_month_rule text NOT NULL,
  stop_on date, stop_reason text, stop_by uuid REFERENCES public.erp_staff(id),
  CHECK (start_on<=signed_end_on AND signed_end_on<=current_end_on),
  CHECK ((auto_renew AND renew_months IS NOT NULL AND renew_months>0) OR (NOT auto_renew AND renew_months IS NULL))
);
CREATE TABLE public.erp_contract_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), contract_id uuid NOT NULL REFERENCES public.erp_contracts(id),
  event text NOT NULL, effective_on date NOT NULL, old_end date, new_end date, staff_id uuid REFERENCES public.erp_staff(id),
  dm_state text, at timestamptz NOT NULL DEFAULT now(), UNIQUE(contract_id,event,effective_on)
);
CREATE TABLE public.erp_contract_bills (
  contract_id uuid NOT NULL REFERENCES public.erp_contracts(id), supply_month date NOT NULL,
  service_kind text NOT NULL CHECK (service_kind IN ('once','monthly')),
  bill_id uuid NOT NULL UNIQUE REFERENCES public.erp_bills(id), origin text NOT NULL CHECK (origin IN ('automatic','staff','linked')),
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(contract_id,supply_month),
  CHECK (extract(day FROM supply_month)=1)
);
CREATE UNIQUE INDEX erp_contract_once_bill ON public.erp_contract_bills(contract_id) WHERE service_kind='once';
```

③에서 체결된 정기 계약은 ④ 활성화 시 `contract_id` 고유 키로 조건을 복원한다. 금액·기간·현장 누락은 ‘확인 필요’ 과제로 두고 0원·오늘 날짜로 채우지 않는다. 구독 생성과 청구 출처 저장 시 계약의 `service_kind`와 조회한 청구의 거래처·현장·공급월을 검사한다. 같은 1B 청구를 두 계약에 배분하는 기능은 2A 범위 밖이다. 원장과 활동에 실제 자동/수동 경로를 남기며 이관 시 기존 청구의 상태·금액·승인 정보를 바꾸지 않는다.

### ⑤ 여러 드라이브 계정·첨부·자동 저장

```sql
CREATE TABLE public.erp_drive_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), staff_id uuid NOT NULL REFERENCES public.erp_staff(id),
  google_account_id text NOT NULL, label text NOT NULL, audience text NOT NULL CHECK (audience IN ('private','team')),
  folder_id text, state text NOT NULL CHECK (state IN ('active','reconnect','disconnected')),
  key_version integer, refresh_cipher bytea, iv bytea CHECK (octet_length(iv)=12), tag bytea CHECK (octet_length(tag)=16),
  created_at timestamptz NOT NULL DEFAULT now(), disconnected_at timestamptz,
  UNIQUE(staff_id,google_account_id), CHECK(num_nonnulls(key_version,refresh_cipher,iv,tag) IN (0,4)),
  CHECK(state<>'active' OR refresh_cipher IS NOT NULL), CHECK(state<>'disconnected' OR refresh_cipher IS NULL)
);
CREATE TABLE public.erp_drive_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), connection_id uuid NOT NULL REFERENCES public.erp_drive_connections(id),
  entity text NOT NULL, entity_id uuid NOT NULL, file_id text NOT NULL, name text NOT NULL, mime_type text NOT NULL,
  web_view_link text, created_by uuid REFERENCES public.erp_staff(id), created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz, UNIQUE(connection_id,entity,entity_id,file_id)
);
CREATE TABLE public.erp_drive_copies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), document_id uuid NOT NULL REFERENCES public.erp_quote_files(id),
  connection_id uuid NOT NULL REFERENCES public.erp_drive_connections(id), folder_id text NOT NULL,
  file_id text, state text NOT NULL CHECK (state IN ('pending','uploading','stored','failed','review','paused')),
  checked_at timestamptz, error_class text, UNIQUE(document_id,connection_id,folder_id), UNIQUE(connection_id,file_id)
);
```

⑤ 운영 SQL은 `PHASE2A-05.sql`이다. 판별 연결·폴더를 `erp_drive_destinations`에, 직원·세션에 묶은 일회용 상태 해시를 `erp_drive_oauth_states`에 저장한다. ②·③의 실제 PDF 원장은 `erp_quote_files`이며 `original`과 `signed`가 같은 판에 속한다. 재시도 가능한 사본은 다음 실행 시각을 기록하고, 전송 결과를 검증할 수 없는 사본은 ‘사본 확인 필요’로 보낸다. 원본 고정·서명 제출이 커밋된 뒤에 사본을 예약하고, 탭을 닫았거나 전송이 밀렸으면 기존 09:30 서명 유지 작업이 한 번에 최대 8건을 이어받는다. 키를 교체하면 해당 작업이 미사용 계정도 한 번에 최대 8건까지 Google 호출 없이 재암호화한다.

개발은 `NODE_ENV=development`에서 `http://localhost:5000`에 로그인한다. 등록할 콜백은 `http://localhost:5000/api/erp/drive/callback`이다. 운영은 `https://simda.kr/api/erp/drive/callback`을 사용한다. 운영 확인 8·9의 전환 상수는 `server/erp/drive-google.ts`의 `drivePkce`와 `allowPickedFolder`다.

허용 대상은 처음에 거래처·현장·기회·견적·계약이고 이후 지원사업 등도 같은 첨부 방식을 쓴다. FK 없는 다형 대상은 서버가 대상 종류별 실제 행과 직원 권한을 확인한다. 파일·폴더명에도 평문 정제와 출력 가림을 적용한다. 업로드를 재개하려면 같은 연결·폴더·파일 ID이고 여전히 저장 권한이 있어야 한다. `revoke`가 동일 Google 앱의 다른 연결에 영향을 주면 다음 자격 확인에서 그 연결도 ‘재연결 필요’로 표시한다.

### 묶음마다 확인할 소유자·RLS·권한

```sql
-- 각 운영 파일에서 BEGIN 직후
DO $$ BEGIN
  IF current_user <> 'simda_app' THEN RAISE EXCEPTION 'simda_app 연결 필요'; END IF;
END $$;
-- 해당 묶음의 모든 새 표를 열거한다. 아래는 ① 두 표의 공통 마감 예시.
DO $$
DECLARE t regclass; r text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.erp_opportunities'::regclass,'public.erp_tasks'::regclass] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC, anon, authenticated',t);
    IF NOT EXISTS (SELECT FROM pg_class WHERE oid=t AND relrowsecurity AND pg_get_userbyid(relowner)='simda_app')
       OR EXISTS (SELECT FROM pg_policy WHERE polrelid=t) THEN RAISE EXCEPTION '소유자/RLS 확인 필요 %',t; END IF;
    FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
      IF has_table_privilege(r,t,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      THEN RAISE EXCEPTION '클라이언트 권한 발견 % %',t,r; END IF;
    END LOOP;
  END LOOP;
END $$;
```

②~⑤의 각 파일에도 해당 묶음에 나열한 **모든 표**를 포함한다. ② 견적번호 시퀀스는 `simda_app` 소유, `REVOKE ALL ON SEQUENCE ... FROM PUBLIC,anon,authenticated`와 실효 USAGE/SELECT/UPDATE 권한 0을 확인한다. 새 보호 함수의 PUBLIC/anon/authenticated 실행 권한도 회수한다. 기존에 변경한 결재·MCP 표의 소유자·RLS·정책·권한도 검사한다. 한 건이라도 어긋나면 전체 트랜잭션을 취소한다. 리허설은 운영과 분리한 DB에서 신규 설치·기존 청구/출금/구형 MCP 연결이 들어 있는 상태 둘 다 진행한다. 익명 고객의 서명 요청도 서버 검증 후 서버 역할로만 처리하며 anon용 SQL 정책을 열지 않는다.

## 10. 기본값·사용자 준비·운영 확인

### 기본값(사용자 검토 대기)

| 항목 | 이번 설계에 적용한 기본값 |
|---|---|
| 1. 홈페이지 문의 | 상담 예약과 B2B 협업 폼의 신규 접수를 기회로 자동 생성한다. 대표가 최초 담당, 전화·소개·메일은 수동 접수한다. |
| 2. 견적·승인 | 견적 유효기간은 작성일 기준 30일, 초대는 최대 7일. 외부 전달은 모두 지정 대표 승인, 자기 발송은 재확인과 사유를 받는다. 직인은 선택한다. |
| 3. 서명·전달 | 서명용 견적 한 판을 한 계약으로 체결한다. 그린 서명과 타자 서명을 둘 다 받는다. 이메일을 기본으로 하고 미설정 시 승인된 수동 전달을 쓴다. 기관 지정 서명은 담당자 확인으로 돌린다. |
| 4. 정기 청구 | 매일 09시대 크론, 매월 1일 기준 초안·공급월 말일 작성일, 일부 월은 합의 금액을 확인한다. 밀린 달은 계약당 3개월까지 자동, 넘으면 대조. 자동 갱신 기본 해제, 약정 시 1개월 단위, 30일·7일 전 알림. 방문 생성은 2B다. |
| 5. 드라이브 | 회사 공용 계정을 첫 저장 후보로 두고 owner가 실제 계정을 연결해야 활성화한다. 저장 폴더는 앱이 만든 ‘심다 ERP’ 폴더가 기본이고, 다른 폴더는 Picker로 고른다. 개인 연결은 기본 비공개. 연결 전에는 ERP에 원본을 보관한다. |
| 6. 보관 | 계약 원본·완료본·서명·증명 원장은 계약 종료 회계연도 장부 폐쇄 후 10년. 서명 없이 닫힌 초대의 열람 IP·User-Agent는 닫힌 뒤 1년. |

### 사용자가 준비할 일과 미설정 시 동작

| 준비물 | 준비 방법·없을 때 화면 |
|---|---|
| 회사 정보와 계약 서식 | 심다 상호·공급자 정보·대표 연락처, 수신자에게 보여 줄 정기관리/단건 조건, 개인정보 안내(수집 항목·목적·보존 기간)·동의 문안과 전자서명 약정 문구(3장)를 검토한다. 기존 공급자 정보를 재사용한다. 필수 계약 정보가 빠진 견적은 초안·미리보기까지 가능하고 고객 전달 시 누락 항목을 보여 준다. 직인 PNG는 선택이며 미등록 시 무직인 서식으로 출력한다. |
| 발신·보관 메일 | 발신 주소(`simda.kr`)·회사 보관 수신함(`ERP_SIGN_ARCHIVE_EMAIL`)·회신 담당을 정하고 기존 SMTP에서 사용 승인한 주소를 설정한다. Vercel DNS에 `_dmarc.simda.kr` TXT `v=DMARC1; p=none; rua=mailto:<보고서 받을 주소>`를 추가하고, 카페24 관리에서 simda.kr DKIM 서명이 꺼져 있으면 켠다. 테스트 메일 한 건을 받아 발신 표시·첨부·스팸/반송을 확인한다. SMTP 또는 보관 주소가 없으면 해당 자동 송달만 ‘꺼짐’으로 표시하고 승인된 수동 전달·ERP 완료본 다운로드를 제공한다. |
| Google 계정·폴더 | 회사 구글 계정으로 Google Cloud 프로젝트(예: `simda-erp`)를 만들고 Google Drive API와 Google Picker API를 켠다. 브랜딩(앱 이름 ‘심다 ERP’, 지원 이메일, 홈페이지 `https://simda.kr`, 개인정보처리방침 주소, 승인된 도메인 `simda.kr`), 대상 **외부**와 테스트 사용자, 데이터 액세스 범위 `drive.file`·`openid`·`userinfo.email`만, 웹 애플리케이션 OAuth 클라이언트(리디렉션 URI `https://simda.kr/api/erp/drive/callback`과 로컬 콜백을 정확히 같은 문자열로), 리퍼러·API 제한을 건 API 키, 프로젝트 번호를 준비한다. 시험이 끝나면 **앱 게시(프로덕션)**를 누른다. 운영 담당이 5장 환경 변수 다섯 개를 Vercel에 넣는다. 대표/직원은 각자 해당 계정에 동의한다. 준비 전에는 ‘드라이브 연결 꺼짐’이다. |
| 인수 시험 | 대표와 박근수의 ERP/Slack 연결을 확인하고 비식별 테스트 견적 한 건으로 승인→서명→ERP/양쪽 메일/두 계정 중 지정된 폴더→다음 공급월 초안을 대조한다. Slack 연결이 없으면 알림 대상 일은 ERP 오늘에서 본다. 운영 반영은 묶음별 SQL·권한 점검 결과를 확인한 뒤 진행한다. |

### 조사 결정 요약

근거·실험·출처는 [PHASE2A-RESEARCH.md](PHASE2A-RESEARCH.md)에 있다. 버전은 설치할 때 이 판으로 고정한다.

| 주제 | 결정 | 본문 |
|---|---|---|
| PDF·한글 글꼴 | `pdfkit` 0.21.0(그리기, `doc.table()` 금지) + `pdf-lib` 1.17.1(합치기·서명 그림만, 글꼴 금지). Pretendard 1.3.9 TTF 원본 2개를 `server/erp/fonts/`에, `OFL.txt` 동봉. 빌드 스크립트 세 곳(배너 `createRequire` 이름, `data.trie`·글꼴 복사, `font` 옵션) 변경 | 2장 |
| 전자서명·증거 보존 | 약정 전자서명(전자서명법 제3조 제2항), 그린 서명과 타자 서명, 증명 기록 12항목, 계약 종료 후 10년 보관. 기관 지정 방식을 자체 서명이 충족한다고 표시하지 않는다 | 3장 |
| 서명 페이지 | `/sign#<token>`, 채널톡 제외·외부 글꼴 차단, `config.json` 라우트 헤더·CSP, DB 공유 속도 제한, GET 무상태 | 3장 |
| 메일 송달 | 카페24 SMTP 유지, `nodemailer` 10.6.3 업그레이드를 ③ 앞에, 요청 메일은 링크만·완료 메일에 PDF, From `simda.kr`, DMARC `p=none`. SMTP가 꺼져 있거나 결과가 불명이면 성공 배지를 달지 않는다 | 3장 |
| 정기 청구 크론 | `crons` 별도 항목 ‘09시대’(`45 0 * * *` UTC), 15분 만료 잠금 행, 계약당 3개월 따라잡기, `(contract_id, supply_month)` 고유, 민법 제157·160조 | 4장 |
| Google OAuth·Picker | `drive.file`+`openid`+`email`, `prompt=select_account consent`, 외부+프로덕션 게시, `fetch` 직접 호출, ‘심다 ERP’ 폴더 기본, `supportsAllDrives=true` | 5장 |
| 칸반 | 라이브러리 없이 모든 카드에 ‘단계 이동’ 선택, PC는 HTML 끌어 놓기 | 7장 |

### 운영 확인

조사에서 공식 문서나 실험으로 닫지 못한 항목이다. 구현·배포 중 시험이나 설정 화면으로 확인한다. 확인 전에는 ‘확인 전 동작’대로 구현하고, 결과가 다르면 같은 칸의 대안으로 바꾼다. 어느 항목도 묶음 순서를 막지 않는다.

| # | 확인할 것 | 시점·담당 | 확인 전 동작 / 결과가 다를 때 |
|---|---|---|---|
| 1 | 전자서명법 제2·3조, 전자문서법 제4·4의2·5조, 상법 제33조, 국세기본법 제85조의3, 민법 제157·160조의 현행 문구를 국가법령정보센터 원문과 대조 | ③ 배포 전, 개발 | 3·4장 인용대로 구현한다. 문구가 다르면 3·4장과 동의 문안을 고친다. |
| 2 | 화면 서명 그림이 민사소송법 제358조 추정을 받는지, 약정 조항 문구의 법률 검토 | ③ 운영 전, 대표(자문) | 약정 문구를 넣고 증명 기록으로 입증하는 3장 방식. 자문 결과는 문구에만 반영한다. |
| 3 | 보관 기간 확정(계약 증거 10년, 미서명 초대 열람 IP·User-Agent 1년) | ③ 운영 전, 대표 | 기본값 6으로 구현한다. 바뀌면 만료일 계산값과 고지 판만 바꾼다. |
| 4 | 모두싸인·글로싸인 감사 추적 인증서 샘플 1부와 12항목 대조(문서 해시 포함 여부) | 선택, 대표 | 12항목 그대로. 빠진 항목이 보이면 증명 쪽에 더한다. |
| 5 | 운영(Node 24, `icn1`) 콜드 스타트에서 첫 PDF 생성 시간 | ② 프리뷰 배포, 개발 | 5초 안이면 통과. 넘으면 글꼴 바이트를 모듈 범위에서 한 번만 읽는지부터 본다. |
| 6 | 20자 이상 한글 상호의 표 칸 줄바꿈을 그림으로 확인 | ② 시험, 개발 | pdfkit 기본 줄바꿈. 음절 중간 끊김이 어색하면 상호 칸을 넓히거나 글자 크기를 줄인다. |
| 7 | 로고 없이 프로덕션 게시한 구글 동의 화면의 앱 이름·경고 표시 | ⑤ 게시 직후, 대표 | 로고 없이 게시한다. 경고가 뜨면 브랜드 확인 절차를 밟는다. |
| 8 | 구글 웹 클라이언트 토큰 교환이 PKCE `code_verifier`를 받는지 | ⑤ 구현 중, 개발(테스트 계정) | PKCE S256을 붙인다. 거절되면 빼고 `state`+클라이언트 시크릿으로 간다. |
| 9 | Picker로 고른 폴더에 `drive.file`로 새 파일 생성 | ⑤ 구현 중, 개발 | ‘심다 ERP’ 폴더 저장. 실패하면 폴더 고르기를 닫는다. |
| 10 | iOS 사파리·안드로이드 크롬에서 Picker 열림 | ⑤ 인수, 개발 | 안 열리면 폰에서는 Picker 메뉴를 숨기고 PC에서 붙인다. 자동 저장은 영향 없다. |
| 11 | 연결할 구글 계정 목록과 종류(개인 Gmail / Workspace), Workspace면 관리자의 서드파티 앱 정책 | ⑤ 연결 전, 대표 | 개인 Gmail로 먼저 시험한다. Workspace 계정이 막히면 그 관리자 콘솔에서 앱을 허용한다. |
| 12 | 카페24의 simda.kr DKIM 서명, 메일당 크기·하루 발송 한도 | ③ 배포 전, 대표 | Gmail ‘원본 보기’에서 DKIM이 pass가 아니면 카페24에서 켠다. 한도는 2인 발송량(완료본 100KB 안팎)으로 가정한다. |
| 13 | `nodemailer` 10.6.3에서 카페24 TLS 1.0 예외(`minVersion: "TLSv1"`, 낮은 SECLEVEL) 동작 | 업그레이드 직후, 개발(시험 1통) | 통과하면 배포한다. 실패하면 배포하지 않고 `tls` 옵션을 고친다. 그동안 ③은 수동 전달로만 연다. |
| 14 | 네이버·다음 주소로 서명 요청 메일 시험 발송(스팸함 여부) | ③ 인수, 개발 | 스팸함이면 DKIM·DMARC 정렬부터 다시 본다. |
| 15 | Vercel 요금제(Hobby/Pro), 기존 크론이 대시보드 Cron Jobs에 등록돼 있는지 | ④ 배포 전, 대표 | ‘09시대’로 가정한다. 등록이 안 보이면 `config.json`에 `crons`를 넣는다. |
| 16 | iPhone에서 칸반 카드 HTML 끌어 놓기 | ① 인수, 개발 | 안 돼도 ‘단계 이동’ 선택으로 같은 작업을 마치면 통과다. |
