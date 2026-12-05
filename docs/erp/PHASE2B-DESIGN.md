# ERP 2B 설계 — 현장 방문·보고서·추가 작업 청구

작성 2026-12-05. 기준 판 `a60bee2`. **완료 기준은 박근수가 폰의 ‘오늘 방문’에서 자기 현장을 열어 점검·사진·메모를 저장하고 보고서를 완성하는 것**이다. 대표(owner)는 일정과 발송을 관리한다. 단위 업무는 **현장**이다. 한 거래처에 지점이 둘이면 달력·관리 대상·보고서·요청도 지점별로 구분한다. [로드맵 1·2·3·5장](ROADMAP.md) · [계획서 4-2·8장](PLAN-v2.md) · [1A 화면·DB 규칙](PHASE1A-DESIGN.md) · [1B 청구·결재](PHASE1B-DESIGN.md) · [2A 계약·공개 페이지·드라이브](PHASE2A-DESIGN.md)

## 0. 사용 흐름과 범위

| 누가 | 실제로 하는 일 | 다음에 확인할 결과 |
|---|---|---|
| 계약 담당 | 서명된 사무실 정기관리 계약에서 ‘매월 두 번’ 원문을 읽고 현장·담당·첫째/셋째 수요일·시간대를 확정한다. | 앞으로 42일의 방문이 한 번씩 생기고 휴무일과 배정 겹침이 보인다. 비정기·단건도 수동으로 한 건 잡을 수 있다. |
| 박근수 | 전날 저녁 Slack DM을 보고, 현장에서 폰의 ‘오늘 방문’ → 현장 → 로비의 몬스테라를 연다. 물주기·잎 상태를 체크하고 전후 사진과 작업 메모를 남긴다. | 저장한 항목 수와 전송 상태가 보인다. ‘방문 완료’에는 완료 시각이 찍히고 다음 방문이 보인다. 사진 저장 실패는 해당 사진에 표시한다. |
| 박근수 → 대표 | 보고서 미리보기에서 고객에게 보일 설명·사진·수신처를 확인하고 발송 승인을 요청한다. 대표가 같은 판을 확인한다. | 승인한 PDF가 고객에게 발송되고 지정한 드라이브에 사본을 남긴다. 메일 접수·드라이브 저장·고객 설문 응답은 각자 결과를 표시한다. |
| 담당 → 청구 담당 | 방문 중 화분 교체 두 개를 추가 작업으로 기입하고 담당자가 확인한다. | 12월 완료분은 원칙적으로 1월 공급월 청구 초안의 별도 품목이다. 방문에는 청구 번호가 남고 1B에서 발행 여부를 확인한다. |
| 고객 → 담당 | “잎이 노래요”라는 전화·메일·카톡·홈페이지 연락을 직원이 접수해 현장을 확인하고 기존 방문에 붙이거나 새로 배정한다. | 방문 뒤 결과를 기록하고 회신해 종결한다. 고객은 승인된 보고서 메일에 초대가 있으면 별점과 한 줄 의견을 한 번 남긴다. |

1A의 현장 주소·연락 담당, 2A의 서명 계약·구독과 ‘오늘’, 1B의 청구·승인, 2A ⑤의 드라이브 계정을 이어 쓴다. 시공·큐레이션 단건, 계약 없는 긴급 출동도 기록한다. 노션·사진첩 자료는 필요한 사례를 직원이 현장을 확인해 등록한다. 2B 자동 생성은 도입일 이후부터다. 재고 입출고·원가·구매발주·노션 일괄 이관·공개 방문 예약·상시 위치 추적은 범위 밖이다.

## 1. 현장 관리 대상·일정·오늘

**현장 관리 대상.** 현장 상세의 ‘관리 대상’에서 식물·화분·설비의 이름(필수), 수량(양의 정수), 위치(예: 로비 창가), 설치일(미상 허용), 상태(정상/관찰/교체 필요/사용 종료), 대표 사진을 본다. 같은 위치에서 함께 관리하는 동일 대상은 수량 한 줄, 상태나 위치가 다르면 줄을 나눈다. 교체는 날짜·수량·사유·담당·선택 방문 및 이전/새 대상 ID를 저장한다. 세 개 중 하나를 교체하면 원 대상 수량은 둘, 새 대상 하나와 교체 이력 한 건을 같은 거래에서 저장한다. 전체 교체는 기존 대상을 사용 종료한다. 대상과 이력은 보관해도 과거 점검에 당시 이름·위치·수량이 남는다. 2C는 관리 대상 ID와 재고 품목 ID의 대응표를 자기 묶음에서 만든다. 여기서는 안정적인 ID와 교체 수량만 제공한다.

**일정 카드.** 현장(필수)·거래처(현장에서 결정)·계약(선택)·활성 담당 직원 한 명·서울 예정일·시작/종료 시각 또는 ‘시간 미정’·상태·방문 목적·연결 요청을 표시한다. 주소가 있으면 고정된 카카오맵 검색 또는 네이버 지도 검색 URL에 주소만 인코딩해 새 창으로 연다. 예시는 `https://map.kakao.com/link/search/{인코딩한 주소}`, `https://map.naver.com/p/search/{인코딩한 주소}`다. 지도 API·키·좌표·nmap/intent 앱 스킴은 쓰지 않는다. 주소가 비면 ‘주소 미등록’과 현장 편집 링크를 표시한다.

| 상태 | 가능한 동작과 기록 |
|---|---|
| 예정 | 완료·연기·취소·미방문으로 전환. 배정과 재배정은 대표, 배정 직원은 자기 방문의 시간 변경·연기·결과 입력. 직원이 새 수동 방문을 만들면 자신에게 배정한다. |
| 연기 | 시간만 바꾸면 상태를 유지하고 사유는 생략한다. 날짜를 바꾸면 사유와 이전 일시·변경자를 남기며, 새 예정일은 서울 오늘부터 선택한다. 새 날짜를 아직 모르면 ‘재조정 필요’와 현장명·주소를 뺀 ‘방문 재조정 필요’ 할 일과 권한을 확인하는 방문 상세 링크로 두고 달력의 날짜 미정 목록에서 찾는다. 날짜가 정해지면 같은 ID에 입력한다. |
| 미방문 | 예정일 도래 후 사유와 실제 확인자를 기록. 날짜가 지났다는 사실만으로 미방문 처리하지 않는다. 재방문을 정하면 후속 수동 방문을 연결한다. |
| 취소 | 사유 필수. 남은 회차는 유지한다. 연결된 열린 요청은 다시 ‘접수’로 돌리고 담당자에게 재배정 할 일을 준다. |
| 완료 | 실제 방문일은 서울 날짜 기준 생성일부터 오늘까지 양 끝을 포함한다. 체크 결과와 실제 완료 시각을 보존한다. ③ 이후에는 3장의 완료 조건을 쓴다. 정정은 대표가 사유를 남기고 보고서 새 판으로 한다. 완료·취소·미방문 이력은 생성기가 덮어쓰지 않는다. |

같은 직원·같은 날·열린 상태(예정/날짜 있는 연기)에서 시간대가 `시작A < 종료B AND 시작B < 종료A`이면 양쪽 시간을 보여 준다. 10~11시와 11~12시는 겹치지 않는다. 시간이 미정인 날은 ‘시간 확인 필요’다. 두 대의 폰이 동시에 배정할 때도 서버가 대상 직원 행을 고정 순서로 잠근 뒤 재검사한다. 새 경고가 생기면 확정 화면으로 돌려보내고 명시적으로 겹침을 수락한 직원·사유를 남긴다. 방문 화면(달력·오늘·목록·CSV·봇/MCP 방문 조회)에서 member에게는 자기 배정 방문만 보인다. 1A 현장·거래처 단건 조회와 `find_sites`는 두 직원 모두 사용할 수 있다. 담당 없는 현장에 직원이 본인 수동 방문을 만들면 그 현장의 관리 대상도 관리할 수 있다. 날짜·담당이 바뀌면 이전 확인은 만료된다. 자동 생성 때 겹치는 회차에는 ‘배정 확인 필요’를 표시하고 같은 담당·날짜에 할 일 한 건을 만든다. 마지막 겹침이 해소되면 상대 방문의 표시와 할 일을 함께 닫는다. 직원이 시간을 바꾸거나 경고를 확인하기 전에는 겹침 해소로 표시하지 않는다.

**화면.** ‘현장 일정’ 런처에서 PC는 의존성 없는 CSS grid 월·주 달력과 목록, 폰은 오늘부터 날짜별 목록을 기본으로 한다. 월·주 이동, 오늘로 돌아가기, 담당·현장·상태 필터는 같은 조회 조건을 쓴다. 날짜는 ‘날짜 바꾸기’의 input type=date와 사유로 옮긴다. 끌기 동작은 제공하지 않는다. 주의 첫날은 월요일, 날짜 범위는 서울 날짜의 시작 포함·끝 제외다. ‘오늘’은 할 일과 분리해 오늘 날짜의 열린 방문을 시간순(시간 미정은 뒤)으로 보여 주고 완료는 접어 둔다. 지난 미완료·날짜 미정은 따로 보인다. 할 일 한 건을 방문 한 건으로 더해 세지 않는다. 카드에는 시각·현장·상태·지도·‘점검 열기’가 있다. 빈 목록, 로딩, 실패 후 다시 시도, 키보드 날짜 이동·목록 보기와 44px 터치 버튼을 제공한다. [공통 셸](../../client/src/erp/WorkspaceShell.tsx) · [상세 틀](../../client/src/erp/RecordPage.tsx) · [CRM 오늘·할 일](../../client/src/erp/Crm.tsx)

## 2. 정기계약에서 방문 자동 생성까지

**담당자가 규칙을 확정한다.** 계약 상세에 2A의 서명 원문 `erp_subscription_terms.visit_cycle`, 현장의 선택값, 계약 유효기간·담당·현장을 나란히 표시한다. 현장의 네 선택값은 주 1회·월 2회·월 1회·비정기다. “격주 수요일”, “월 2회”를 같은 것으로 간주하지 않는다. 일치하는 문구만 선택지로 제안하고 요일·시각·주차를 모르면 비워 둔다. 담당자가 처음 세 회차와 휴무·겹침을 미리 보고 적용 시작일과 함께 ‘규칙 확정’을 눌러야 생성된다. 비정기는 수동 전용이다. 서명 범위·횟수 변경은 2A 변경 계약으로 처리한다. 운영 요일만 바꾸면 기존 규칙을 종료하고 새 판과 효력일을 남긴다. [2A 설계 4·8장](PHASE2A-DESIGN.md) · [구독 기간 계산](../../shared/erp-subscriptions.ts) · [현장 선택지](../../shared/erp-options.ts) · [계약 화면](../../client/src/erp/Contracts.tsx)

| 정할 값 | 생성 규칙 |
|---|---|
| 주 1회(weekly) | ISO 요일 1~7 중 하나. 회차 키는 그 주 월요일 날짜. 연말에도 달력상의 월요일로 식별한다. |
| 격주(biweekly) | 기준 주 월요일과 ISO 요일을 확정하고 격주마다 그 요일을 생성한다. 키는 `B/기준에서 짝수 주인 월요일`이다. |
| 월 1회·월 2회(monthly-nth) | 월 안의 (주차, 요일) 목록을 정한다. 주차는 첫째~넷째 또는 마지막이다. 월 2회는 서로 다른 두 차례(기본 제안 같은 요일의 첫째·셋째, 순서 고정)이며 첫째 화요일·셋째 목요일처럼 다른 요일도 고를 수 있다. 예를 들어 첫째·셋째 수요일은 그 달의 첫 번째·세 번째 수요일이다. 달에 따라 넷째와 마지막이 같아지는 조합은 미리보기에서 거절한다. 키는 공급과 무관한 방문 월과 슬롯 1·2다. |
| 시간과 기간 | 시작·종료 시각 둘 다 입력하거나 시간 미정. 기본은 서울 오늘부터 42일(오늘 포함, 오늘+42일 제외), 확정한 규칙·도입일·서명 계약 기간의 교집합. 해지 효력일은 포함하지 않고 약정 종료일은 포함한다. 비활성 담당·현장 미지정은 대표 할 일로 둔다. |
| 주말·공휴일 | 기본은 약속한 원래 날짜를 보존하고 ‘휴무 확인’으로 표시, 일괄 자동 이월을 하지 않는다. 승인된 현장 약정이면 그대로 방문, 그 외에는 담당자가 고객과 조정해 같은 방문을 연기한다. 미확인 연도에는 ‘공휴일 미확인’을 표시하고 토·일과 회사 휴무를 건너뛰어 앞 평일을 제안한다. 앞 영업일 제안의 하한은 서울 오늘이다. 확정 및 생성 결과에 자료 출처 `@hyunbinseo/holidays-kr 5.2027.2`를 남긴다. `date-fns@3.6.0`으로 세 구조를 계산한다. 휴일은 `@hyunbinseo/holidays-kr@5.2027.2`의 비동기 `await isHoliday(date)`, `await getHolidayNames(date)`와 회사/임시 휴무 표를 합친다. 2018~2027 밖의 RangeError는 미확인으로 두고 앞 영업일만 제안한다. rrule·천문연 API는 사용하지 않는다. |

**멱등성과 수정.** 계약과 효력 기간을 잠근 뒤 `(contract_id, occurrence_key)` 고유 키로 채운다. 예를 들어 `W/2027-01-04`, `M/2027-01/2`다. 규칙 판·실제 방문일·담당은 키에 넣지 않는다. 원예정일과 규칙 판을 남기고 수동 이동·취소·재배정을 표시한다. 같은 회차를 옮겨도 원래 날짜가 되살아나지 않는다. 대표는 다음 회차 날짜로 연기한 기존 방문을 그대로 두고 ‘새 회차도 생성’을 선택할 수 있다. 미리보기는 직원에게 다른 담당 방문의 영향 건수만 표시한다. 열린 회차 취소 또는 다른 담당 회차 변경은 대표가 확정한다. 규칙 변경은 효력일 이후의 자동 생성·미착수 회차만 변경 전후로 제시한다. 주→월 등 키 체계가 달라지면 기존 미래 회차와 신규 후보를 함께 대조해 대표가 교체를 확정한다. 수동 변경·보고서 작성 중·고객 요청 연결·종료 이력이 겹치면 자동 대체를 멈추고 기존 방문 유지 또는 담당자가 후속으로 연결한다. 폐기된 키의 재개도 대표가 같은 행을 명시적으로 복구한다.

**생성 시점과 중단.** 규칙 확정·방문 완료 직후에는 해당 계약만 채우고 가장 빠른 다음 방문을 돌려준다. 기존 회차가 있으면 그 ID를 반환한다. 창 안에 다음 방문이 없으면 다음 계산일을 안내하고, 계약 종료·비정기이면 그 이유를 표시한다. 매일 기존 `/api/erp/subscriptions/sync`(00:45 UTC, 서울 09시대)의 별도 단계에서 누락분을 보충한다. 기존 00:00 세금계산서·00:15 CRM·00:30 서명/드라이브와 합쳐 등록 항목은 네 개다. 구독 갱신 결과를 다시 읽으며, 방문 단계의 실패·시간 예산·누락 표가 기존 월 청구에 영향을 주지 않게 작업 결과와 재시도를 분리한다. 작업별 키 `erp-visits/generate`에 기존 `withErpJobLock`의 DB 시각 15분 임대와 실행 UUID를 사용한다. 실행은 임대와 함수 제한 안에서 건별 커밋, 다음 계약부터 재개한다. 크론 인증·동시 실행 건너뛰기·소유자 일치 해제를 재사용한다. 규칙 확정/완료 버튼과 크론이 경합해도 최종 방어선은 같은 계약 잠금·회차 고유 키다. 비활성 담당·현장 때문에 회차를 건너뛰면 보충한 구간의 끝을 늘리지 않는다. 담당·현장 복구 뒤에는 창 안을 채우고 이미 지난 누락일은 첫 누락일 기준 할 일 한 건으로 대조한다. 크론 중단 기간의 과거 회차는 소급 완료 처리하지 않고 누락 기간을 담당 할 일 한 건으로 남긴다. [크론 등록](../../vercel.json) · [크론 경로](../../server/erp/routes.ts) · [잠금 행](../../server/erp/job-lock.ts) · [구독 처리](../../server/erp/subscriptions.ts)

| 계약 사건 | 미래 방문 처리 |
|---|---|
| 정상 만료·해지 | 종료일 다음 날 또는 해지 효력일부터 자동 후보를 닫는다. 약정 밖 미착수 자동 방문은 ‘취소’와 계약 사유를 남긴다. 확정 규칙으로 요일을 옮긴 자동 회차는 현재 예정일로 경계를 판단한다. 날짜 미정 연기는 해지 효력일이 42일 창에 들어올 때 대조한다. 수동 이동 전후 날짜 중 하나가 경계를 넘거나 작성 중이면 ‘대조 필요’로 보여 주고 새 자동 방문은 만들지 않는다. 수동 방문 유지 근거는 대표가 기록한다. |
| 동일 조건 자동 갱신 | 2A가 원장에 확정한 `current_end_on`까지 같은 키로 이어간다. 미래 갱신을 가정하지 않는다. 갱신 지연이면 확정 후 채운다. |
| 대체 계약 | 2A `previous_id`와 효력일을 검사하고 선행·후행 계약을 고정 순서로 잠근다. 선행 미래분 정리 → 후행 담당의 규칙 재확정 → 새 계약의 회차 생성. 같은 서비스·현장·날짜의 기존 방문은 대조한 후 연결한다. 완료·보고서·청구의 과거 계약 FK는 유지한다. |
| 담당 변경 | 규칙 기본 담당과 이미 배정된 미래 방문을 구분한다. 대표가 대상 날짜와 변경될 방문을 보고 일괄 확정한다. 수동 배정 예외 및 완료 방문은 제외한다. |

대조를 마친 같은 방문·본문은 다시 열지 않는다. 생성이 막힌 기간은 첫 누락일 한 건만 남긴다. 배정·동기화 문제가 재발하면 해당 할 일은 다시 연다.

## 3. 방문 점검·사진·보고서·승인 발송

**폰에서 점검한다.** 첫 ‘점검 시작’에 현재 현장 관리 대상의 ID·명칭·위치·수량을 복사한다. 대상별로 물주기(실시/불필요), 잎 상태, 해충, 가지치기, 교체 필요를 ‘미점검’에서 시작해 결과·해당 없음·사유 중 맞는 값을 고른다. 관찰·교체 필요는 담당 후속 할 일로 보낼 수 있다. 대상이 없는 첫 방문에는 ‘현장 전체’ 점검과 이유로 마치고 대상 등록으로 연결한다. 내부 출입 메모와 고객에게 보여 줄 조치·다음 관리 안내를 별도 칸으로 둔다. 대표/배정 직원만 작성한다. 임시 저장은 서버가 돌려준 버전·시각을 표시하고 통신이 끊기면 미전송 표시, 나가기 전 확인, 연결 회복 뒤 같은 요청 키로 재시도한다. 버전 충돌은 새 서버 내용을 보여 주고 다시 저장한다.

**사진.** 폰의 카메라·사진 보관함에서 선택한 사진을 방문·대상·요청 중 한 곳에 연결한다. 추천 초안은 방문당 8장, 요청당 3장, 대상 대표 1장, 선택 원본 1장 12MiB·최대 50메가픽셀, 보관용 JPEG 긴 변 1,600px·장당 512KiB다. 원본 파일명·촬영 위치·시각·기기 정보를 보관하지 않는다. ‘사진 찍기’(capture=environment)·‘앨범에서 고르기’에서 받은 사진을 폰에서 createImageBitmap으로 한 번 해독한다. canvas와 toBlob('image/jpeg')으로 보관용 1600px·품질 0.8, 보고서용 1024px·품질 0.7 두 벌을 만든다. 크기 초과 시 더 줄이거나 재촬영하며 두 파일 모두 JPEG만 보낸다. 회전을 반영해 픽셀로 다시 인코딩하고 EXIF/GPS·XMP/IPTC·미리보기 안의 메타데이터까지 제거한다. 사진마다 대상·전/후·짧은 설명·고객 보고서 포함 여부를 확인한다. 고객 포함 기본 해제, 얼굴·명찰·사무실 화면 등은 선택 해제하거나 다시 촬영한다. 방문 전체와 업로드 작업의 누적 상한을 서버에서 확인한다. 파일 크기·실제 형식·픽셀 수를 검증하며 확장자와 브라우저 변환만 믿지 않는다. 파일 하나씩 전송하고 서버가 권한·업로드 키·정제 결과를 확인한 뒤 썸네일과 ‘저장됨’을 보여 준다. HEIC 디코딩 실패 시 ‘JPEG로 다시 선택/촬영’을 제공한다. 미전송 사진은 건별 재시도하거나 제외 이유를 남겨야 완료할 수 있다. 승인된 사진이 없어도 사진 금지 현장은 사유를 남겨 완료한다.

**비공개 사진 저장.** 팀 Pro의 Vercel Blob에 비공개 저장소를 새로 만들고 환경 변수 접두사를 붙여 프로젝트에 연결한다. ERP는 설치된 `@vercel/blob@2.8.2`에 `token: ERP_PHOTO_BLOB_READ_WRITE_TOKEN`을 명시해 `put(key, bytes, {access: "private", token})`한다. 접두사 없이 연결하면 기본 `BLOB_STORE_ID`가 기존 홈페이지 공개 업로드 대상을 바꿀 수 있다. 변수 미설정은 사진 업로드만 끄고 텍스트 점검을 유지한다. 폰에서 줄인 JPEG 한 장은 512KiB 이하여서 ERP 함수 본문 4.5MB 한도 안에 든다. 한 번에 한 장씩 보내며 클라이언트 업로드 토큰을 발급하지 않는다. 서버는 JPEG 구간·치수·길이·종료를 검사하고 메타데이터 구간(APP1·APP13·COM 등)을 제거한 후 저장한다. 읽을 때마다 배정·현장 권한 확인 후 같은 토큰으로 `get()`한 비공개 스트림을 보낸다. DB에는 두 이미지 키·바이트 수·해시를 기록하고 미완료 업로드를 같은 키로 대조해 24시간 지난 예약은 장수에서 제외한다. 25시간 지난 미완료 예약을 보관 작업에서 회수한다. 저장 확정이 실패하면 같은 토큰으로 미확정 객체를 지운다.

사진 전송 실패와 사유를 저장한 제외 예약은 한도에서 즉시 빠진다. 같은 입력 키로 재시도하면 이미 보낸 객체의 길이·해시를 확인하며, 만료된 예약에는 새 객체 경로를 발급한다. 사진 열람 때도 길이·해시를 확인한다.

**완료·동결.** 체크리스트의 미점검 항목마다 미점검 사유, 고객용 작업 요약, 선택 사진 전송 결과를 검증한다. 멱등 완료 요청이 방문 행을 잠그고 서버 완료 시각·실제 방문일(KST)·점검 스냅숏을 고정한다. 당일 입력 기본이며 뒤늦게 입력하면 실제 방문일·사유를 확인한다. 완료 후 사진 추가·문구 정정은 새 보고서 판이다. 점검 초안에서 PDF를 먼저 만들고 4MiB 이내인지 확인한다. 크기를 넘으면 방문과 점검은 편집 상태로 남아 배정 직원이 포함 사진을 다시 고른다. 확정 거래에서 배정·초안·사진을 재검사하고 PDF와 해시를 함께 저장한다. 다음 방문 계산도 별도로 재실행할 수 있다.

**PDF.** 방문 보고서에는 거래처·현장·실제 일시·작업 담당·대상별 점검과 조치·선택 사진/설명·다음 방문(미정 표시)을 싣는다. 내부 메모·출입 정보·추가 작업 단가·수신 주소는 제외한다. 기존 `pdfkit@0.21.0`, Pretendard 보통/굵은 TTF, 한글 줄바꿈·쪽 번호·`maxPdfBytes`를 재사용한다. 긴 목록은 다음 쪽에 표 제목을 반복하고 세로·가로 사진 비율을 보존한다. 폰이 만든 보고서용 1024px JPEG를 그대로 넣고 **최종 바이트 ≤ 4,194,304**를 측정한다. sharp 등 서버 축소 패키지는 쓰지 않는다. 최종 크기를 초과하면 포함 사진을 다시 선택하도록 하고, 이미 고른 사진을 몰래 빼지 않는다. 사진 제외 사유와 점검 관찰은 고객용 PDF에 실린다. 사진·PDF 열람은 직원·대상·시각을 기록한다. 한 번 저장한 판의 PDF·해시·내용은 불변이다. 미리보기·메일 첨부·ERP 내려받기·Drive가 모두 그 바이트를 쓴다. [견적 PDF와 한도](../../server/erp/quote-pdf.ts) · [견적 판 서비스](../../server/erp/quotes.ts)

**고객 발송.** 보고서 수신 주소는 담당자가 해당 현장의 업무 수신자로 확인한다. 서명 견적 수신 주소는 후보로만 제시하고 세금계산서 수신 주소를 자동 사용하지 않는다. 계약 없는 경우도 주소의 출처·확인 시각을 기록한다. 기관의 사진 제공 제한을 먼저 확인한다. 결재를 열 때 보고서 판·해시·수신 주소 한 곳·제목·회신 주소·설문 포함 여부·전달 방식·지정 대표를 고정한다. 1B/2A의 공통 `erp_approvals`에 `visit_report_send`를 추가한다. 대표가 자기 보고서를 보내는 경우에도 ERP에서 PDF/수신자/설문 유무를 다시 보고 자기승인 사유를 입력한다. 주소나 판이 바뀌면 열린 결재를 닫고 새로 요청한다. 반려 사유와 이전 판은 남는다. Slack은 결재 상세 링크만, 결정·발송·재발송은 ERP에서만 한다.

승인 소비와 송달 한 건 예약을 같은 거래에서 커밋하고 그 뒤 SMTP를 호출한다. 중복 클릭은 같은 결과를 돌려준다. SMTP 접수 시각은 ‘메일 서버 접수’로 표시한다. SMTP 4xx는 확인 필요, 확실한 영구 거절은 실패, 접수 여부 불명·선점 뒤 중단은 ‘확인 필요’로 보류한다. 확인되지 않은 재발송을 자동화하지 않는다. 명시적 재발송은 새 승인·새 송달 행, 과거 것은 이력으로 남긴다. SMTP 미설정이면 승인된 PDF를 내려받아 별도 승인한 수동 경로로 전달하고 전달자·시각을 기록한다. 수신처 확인 전에는 초안 작성·ERP 보관까지만 가능하다. [결재 원장](PHASE2A-03.sql) · [기존 SMTP 경로](../../server/email.ts)

**드라이브 저장.** 발송용 PDF 동결과 함께 선택한 계정·폴더·해시로 사본 예약을 커밋한다. 기존 보관 크론이 커밋된 예약을 읽어 사본을 저장하고 재시도한다. 직원은 방문 완료 직후 다음 방문을 볼 수 있다. 2A ⑤의 계정 권한·사전 할당 파일 ID·동일 ID 재시도·실제 바이트 대조·재연결 상태를 그대로 쓴다. 현행 `erp_drive_copies.document_id`는 견적 파일 전용 FK다. 견적 파일로 위장하거나 FK를 해제하지 않고, 보고서용 사본 표에 보고서 판 FK를 두어 기존 업로더에 파일 공급 경로를 추가한다. 저장소 간 같은 외부 ID 재사용을 막도록 기존 Google ID 할당 경로를 사용한다. 계정을 선택하지 않으면 ‘ERP 보관’으로 표시한다. 계정을 선택했으나 폴더·권한·소유자 조건이 맞지 않아 예약할 수 없으면 ‘사본 확인 필요’로 표시한다. 고객 메일에 Drive 공유 권한을 열지 않는다. [드라이브 구현](../../server/erp/drive.ts) · [⑤ 운영 SQL](PHASE2A-05.sql)

## 4. 추가 작업에서 다음 공급월 청구 초안까지

**입력과 확인.** ‘이번 방문의 추가 작업’ 한 줄에는 품목, 수량(양의 정수), 단가(부가세 전 원), 과세/면세, 연결 관리 대상(선택), 고객과 합의한 근거를 적는다. 정액에 포함된 일은 점검에만 기록한다. 확인 전에는 작성 중이다. 완료 방문의 배정 직원이 수량·단가·과세·실제 작업일을 다시 보고 확정한다. 교체 이력을 만들었다는 사실만으로 유상 줄을 만들지 않는다. 기준은 **방문당 유상 줄 전체의 세액 포함 합계 100,000원 이상**이면 대표 추가 확인. 경계 포함, 줄을 분할해도 합계로 판단한다. 대표가 직접 작업한 경우에도 근거를 남긴다. 확인 단위는 방문의 전체 추가 작업 판이다. 수정·추가·철회하면 아직 배부하지 않은 판의 확인을 다시 받고, 이미 배부한 줄은 고정한다. 금액을 뒤늦게 올려 기준을 넘으면 기존 배부액까지 합산해 대표가 증액을 확인한다. 1B 세금계산서 발행 결재는 금액에 관계없이 기존대로다.

**예.** 12월 28일 서울 현장에서 화분 두 개를 개당 20,000원(과세)으로 교체했다. 다음 공급월은 다음 해 1월 1일이다. 1월 정액 공급가 300,000원(과세)에 추가 40,000원 한 줄을 붙이면 공급가 340,000원·세액 34,000원·합계 374,000원이 된다. 물품·수량·단가는 방문에 보관하고 1B 줄에는 표시명(예: ‘12/28 · 화분 교체 · 2개’)과 공급가를 보낸다. 실제 작업일도 계속 표시해 계약의 정산 월과 구분한다. 계약 또는 고객 증빙상 다른 공급시기이면 대표가 근거와 적용월을 대조해 확정한다. 시스템이 세무상 공급일을 임의로 이월하지 않는다.

| 상황 | 처리와 남는 기록 |
|---|---|
| 같은 세율·월 초안 생성 전 | 실제 방문일의 **다음 달 1일**을 목표 공급월로 예약한다. 2A가 서명한 월정액·일할/합의 규칙과 수기 청구 대조를 통과한 뒤, 확정된 해당 계약·현장·목표월의 유상 줄만 붙인다. 일할 계산은 정액 부분에만 적용한다. 월 초안과 `erp_contract_bills` 출처, 줄별 `bill_id`·줄 번호·내용을 같은 거래에서 기록한다. |
| 같은 월 초안이 이미 있음 | 2A의 기존 출처 조회가 ‘이미 있음’으로 반환하는 경로에서도 미배부 줄을 찾는다. 계약 → 청구·관련 유상 줄을 일관된 순서로 잠그고 상태·버전·세율·공급월·담당 확인·수납 배분·기존 항목을 재검사한다. 편집 가능한 `draft`만, 등록된 줄 뒤에 추가한다. 1B의 금액/기본 검증·수납 보호·내용 버전·활동 기록을 같은 거래에서 적용한다. 2A 월초 생성·확인 버튼·늦은 승인 재시도는 같은 배부 결과를 반환한다. |
| 세율 불일치·17번째 줄·합계 상한 | 1B 세율은 **문서당 하나**, 품목은 **1~16줄**, 세액은 과세 줄별 원 단위 반올림, 면세는 NULL이다. 월정액 초안에 맞는 줄만 순서대로 배부하고 나머지는 금액·사유까지 ‘별도 청구 대조’로 보인다. 대표가 같은 공급월의 호환 초안을 고르거나 세율별 보충 초안을 명시적으로 확인한다. 새 초안은 1B에 만들고 추가 작업 ID로 출처를 붙인다. 계약 월 출처 행은 월당 하나를 유지한다. 미확인분을 합치거나 다음 달로 조용히 넘기지 않는다. |
| 대상 청구가 승인 요청 이상·발행·취소, 수동 편집/입금 배분 | 정액에 다른 자료가 이미 연결됐거나 기준과 달라지면 기존 초안·차이·작업 줄을 한 화면에 띄운다. 변경 불가 상태에서는 기존 문서를 고치지 않는다. 대표가 기존 증빙과 줄의 일치를 확인해 연결하거나 선행 청구 취소 여부를 대조한 뒤 별도 초안을 확정한다. 목표 공급월이 계약 마지막 달이고 그 달 정액 초안이 호환되면 자동 배부한다. 계약 종료·교체로 다음 공급월이 없으면 만료 계약의 추가분으로 보류한다. 승계 계약에 자동 전가하지 않는다. |
| 단건·계약 없는 현장 | 단건 납품/시공은 2A 단건 청구 한 건의 공급일·현장·세율이 맞고 아직 초안이면 담당 확인 후 합칠 수 있다. 그 밖에는 대표가 실제 공급일과 고객을 확인해 건별 1B 초안을 생성/연결한다. 계약 없는 현장은 거래처·현장을 필수로 받고 같은 수동 절차를 쓴다. 가짜 구독·월정액을 만들지 않는다. |

품목 표기는 ‘12/28 · 품목 · 1개’이며 등록·확인 시 1B 청구 검사를 거친다. 배부 실패는 방문별로 되돌려 대조함에 남기며 월 정액과 다른 공급월 생성을 계속한다. 담당이 비활성이면 대표가 사유를 남겨 확인을 대행한다. 유효한 정정 줄이 있으면 원본은 합계에서 제외한다. 대조함의 기본 목록은 담당 확인 대기와 예외이며 공급월 대기는 선택해서 본다.

한 줄의 `bill_id`는 **초안에 배부된 ID**다. ‘배부됨(초안)’과 ‘발행 완료’는 1B의 실제 상태로 구분한다. 방문과 청구 양쪽에 서로의 링크를 둔다. 이미 배부한 줄은 일반 청구 편집에서도 위치·표시명·공급가·세율·거래처·현장·월이 달라지면 저장을 막는다. 작성일은 같은 공급월 안에서 변경할 수 있다. 관련 없는 줄은 기존대로 수정한다. 기존 청구가 취소돼도 자동 배부를 풀지 않는다. 대표가 원 청구·원 줄·취소 근거를 확인한 뒤 정정 줄을 새로 연결하고 원본 ID는 보존한다. 도중 실패 시 줄 일부만 배부된 것처럼 보이지 않게 커밋 단위로 되돌린다. 추가 작업 경로에서 결재 요청·볼타 발행·입금 확정을 호출하지 않는다. [1B 품목별 금액 계산](../../shared/erp-billing.ts) · [트랜잭션 안의 청구 초안·편집 검증](../../server/erp/billing-service.ts) · [계약과 월별 출처](PHASE2A-04.sql)

## 5. 고객 요청·처리 결과·만족도

**접수부터 종결까지.** 요청에는 거래처·현장·접수 직원·담당·접수 시각·경로(전화/메일/카톡/홈페이지)·내용·사진(선택)·긴급도(일반/긴급)·상태를 둔다. ‘잎이 노래요’는 해당 현장의 요청함에 한 건 등록한다. 홈페이지는 기존 연락을 직원이 확인해 접수하고 원 문의 식별자가 있으면 저장해 재입력 중복을 막는다. 거래처나 현장을 모르면 기존 문의에서 확인한 뒤 요청으로 옮긴다. 긴급은 ‘오늘’ 상단 및 대표 할 일 한 건으로 표시한다. 시간 보장을 약속하는 자동 회신은 두지 않는다.

| 요청 상태 | 직원이 하는 일 |
|---|---|
| 접수 | 현장 요청 칸반 ‘방문 잡기’에서 가까운 열린 방문을 고르거나 새 방문을 만든다. 같은 현장·거래처만 허용, 요청을 잠그고 같은 거래에서 방문과 연결 상태를 저장한다. 두 번 눌러도 방문 한 건이다. |
| 방문 예정 | 현재 방문과 담당·예정일을 보여 준다. 연기는 같은 링크의 날짜만 변경한다. 취소·미방문은 원 연결 이력을 남기고 재접수, 재방문은 새 연결로 추적한다. 여러 요청을 같은 현장의 한 방문에서 처리할 수 있다. |
| 처리 완료 | 방문이 끝났을 때 요청별 결과를 별도로 확인한다. ‘병충해 없음, 물주기 조정’ 등 결과를 적는다. 전화 안내만으로 해결된 요청은 방문 없이 사유·결과를 등록할 수 있다. |
| 종결 | 담당자가 원래 상담 채널에서 회신하고 채널·시각·직원·요약을 기록한다. 승인된 고객용 보고서를 보내면 해당 송달 결과를 참조할 수 있다. 내부 메모를 자동 회신하지 않는다. 회신 불가/철회는 대표가 사유를 기록해 종결한다. 재접수는 이전 요청 ID를 연결한다. |

**현장 QR 공개 접수 폼은 기본 꺼짐.** 사무실에 붙인 QR은 사진을 찍은 사람이 가져갈 수 있다. 고정 링크만으로 현장 식별·내부 방문 조회·사진 업로드까지 허용할 필요가 없다. 첫 배포는 직원 접수와 기존 홈페이지 연락 경로로 운영한다. 후속 채택 여부는 현장별 회수·교체 가능한 불투명 키, 현장/고객 정보 비노출, 공유 속도 제한·스팸 차단·첨부 격리, 피해 시 해당 QR만 비활성화하는 시험 결과로 판단한다. QR 기본값과 운영 확인은 10장에 둔다.

**만족도 한 번.** 완료한 방문 보고서의 발송 미리보기에서 ‘만족도 링크 포함’을 제안한다. 담당자가 수신자를 확인하고 대표가 설문 제목·한 줄 설명·같은 수신처를 **보고서와 함께 승인**하면 같은 SMTP 메일에 링크 하나를 넣는다. 기본값은 방문당 초대 한 번, 정기관리는 같은 계약·실제 방문의 서울 월별 최대 한 번이다. 단건·계약 없는 건은 방문당 한 번이다. 수신 거부·수신 주소 없음·승인 없음·이미 초대됨이면 건너뛰고 이유를 표시한다. 수동 전달은 기본 PDF만 전달한다. ⑤ 이전 완료분에 설문을 소급 발송하지 않는다.

- 같은 달 두 방문이 경합하면 결재 요청 때 방문·계약월 슬롯을 예약한다. 거절/철회로 아직 전송 시도가 없으면 예약을 풀 수 있다. 승인 소비 시 수신처와 예약을 다시 검사하고 같은 송달 한 건에 묶는다. SMTP에 전달하기 직전 32바이트 난수 토큰을 생성해 SHA-256 해시·7일 만료만 커밋하고 원문은 메모리에서 메일로 넘긴다. 발송 결과 불명은 그 달 상한을 유지한다. 보고서 재발송·설문 미응답·만료로 두 번째 초대를 자동 생성하지 않는다.
- `/survey#<token>`의 GET/HEAD는 안내 셸만 돌려주며 열람·점수·만료 연장·토큰 소모를 기록하지 않는다. 메일에서 별점을 누르면 바로 기록되는 링크는 만들지 않는다. 고객이 ‘설문 열기’를 누르면 프래그먼트를 지우고 같은 출처 POST로 교환한다. 설문 전용 HttpOnly·Secure·SameSite=Strict 세션(최대 30분)과 CSRF를 쓰고 제출 때도 만료·회수·기응답을 다시 검사한다. 서명 세션과 쿠키/서명 키 용도를 분리한다. 1~5점 필수, 한 줄 의견 선택(200자), 마케팅 동의·이름·연락처·GPS 필드는 없다.
- 토큰 해시와 플랫폼이 확인한 IP별로 DB 공유 제한(열기 10회/분, 제출 3회/분)을 걸고 초과는 429, 없는/만료/회수 링크는 같은 안내다. 셸/API는 no-store·no-referrer·noindex,nofollow·동일 출처 CSP, 외부 글꼴·추적·OG 현장명 제외. URL/본문·토큰·점수·의견·IP를 액세스 로그, 봇 모델 문맥이나 활동에 복제하지 않는다. 공개 경로에서 보고서·거래처 주소·다른 응답을 읽을 수 없다. 수신 거부는 ERP에서 현장·수신처 단위로 기록해 결재 요청과 전송 직전에 확인한다. 발송 직전 거부가 확인되면 예약을 해제하고 새 발송 조건을 대표가 확인한다. [2A 공개 페이지](../../server/erp/sign-public.ts) · [공유 속도 제한](../../server/erp/mcp/access.ts)
- 한 거래에서 초대를 잠그고 응답을 한 번 저장한다. 동시 제출·모바일 응답 유실 재시도는 동일 완료 화면으로 끝낸다. **1~2점**이면 `erp_tasks.event_key`에 초대 ID를 사용해 대표의 다음 영업일 후속 할 일 한 건을 같은 거래에서 만든다. 현장을 대상으로 한 일반 할 일에는 ‘방문 만족도 확인’과 내부 링크만 표시한다. 별점·의견은 권한 있는 ERP 상세에서 읽는다. 집계에는 응답 건수와 메일 접수 여부 미확인 건수를 각각 표시한다. 평균은 응답만으로 계산하고 ‘미응답’은 0점으로 집계하지 않는다.

## 6. 공통 화면·API·슬랙·MCP

모바일은 ‘오늘 → 방문 → 점검 → 완료’가 한 경로다. 상세는 상태 막대, 현장·계약·보고서·요청·관련 청구 연결 버튼, 활동 기록, 목록 복귀 시 같은 날짜/필터를 유지한다. PC 요청함은 2A 칸반과 현행 목록을 재사용하고 폰은 단추로 상태를 바꾼다. [공통 칸반](../../client/src/erp/ErpKanban.tsx) · [ERP 서비스 조합](../../server/erp/store.ts) · [CRM 활동·오늘 조회](../../server/erp/crm.ts)

| 주체 | 허용 범위와 서버 검사 |
|---|---|
| member(박근수) | 자기 배정 방문·점검·보고서·방문에 연결된 관리 대상/요청·자신이 접수/담당하는 요청. 배정 계약의 반복 규칙 확정, 자기 방문의 연기·추가 작업 확인·발송 결재 요청. 대상 목록/대표 사진은 현재 담당하는 현장에 한정한다. 공동 현장의 타 직원 보고서·상세 사진·요청은 별도 검사한다. 재배정 후 기존 탭·다운로드·업로드 완료 요청도 권한을 다시 검사한다. |
| owner(대표) | 전체 방문·배정/재배정·규칙 충돌 대조·추가 작업 금액 확인·발송 결정·저평점 후속·보관 및 복원. 비활성 직원에게 배정/발송하지 않는다. 수신 주소·민감 사진·설문 의견까지 볼 수 있는 상세 접근과 다운로드를 기록한다. |
| 고객 | 초대받은 경우에만 설문 한 건. QR·방문 목록·일정 변경·사진 업로드·ERP API 접근은 열지 않는다. |
| 작업 계정 | 인증된 크론과 봇 전용 경로만. 작업자는 계약/발송별 선점과 원장으로 구분하고 직원 행위로 기록하지 않는다. |

| 제안 경로/화면 | 동작 |
|---|---|
| `/api/erp/visits`, `/visits/:id`, `/sites/:id/assets`, `/contracts/:id/visit-rule` | 목록/달력/오늘이 같은 기간·담당 필터를 사용한다. 상세·생성·재배정·연기·취소·점검 완료·규칙 미리보기/확정은 용도별 명령으로 나눈다. ID를 아는 것만으로 접근하지 못한다. |
| `/visits/:id/report-revisions`, `/visit-reports/:id/pdf`, `…/request-approval`, 기존 결재함 | 판·수신처·PDF 해시·예상 버전 대조. 메일 발송은 서버가 유효한 승인 소비 후 실행한다. 권한 없는 목록·상세·링크는 동일하게 가린다. |
| `/visits/:id/extras`, `/service-requests`, `/service-requests/:id/visit` | 확인/청구 대조 및 요청/회신은 원본 현장·상태·담당·버전 검사를 공유한다. 사진은 권한 있는 별도 스트림. |
| `/api/erp/survey/{open,submit}` | 공개 셸 전용 POST API. ERP 쿠키·청구/보고서 API에 접근 권한을 부여하지 않는다. |

**전날 저녁 DM.** 기존 99 서버 Slack 봇의 알림 polling과 `claim → conversation.open → chat.postMessage → result` 경로를 재사용한다. 서울 18:00~21:00 사이에 직원별로 다음 날 열린 방문이 있으면 ‘내일 방문 2건 · ERP 일정 열기’와 인증이 필요한 날짜 링크를 DM 한 번 보낸다. 매번 실제 배정·활성 직원·Slack 연결/허용 목록을 확인한다. 고유 키는 (직원, 내일 날짜), 전송할 때 다시 산출해 0건이면 보내지 않는다. DM에는 주소·출입 메모·사진이 없다. 재배정 후 최신 목록은 링크에서 본다. Slack이 명시적으로 전송을 거절하면 시간창 안에서 다시 시도한다. 전송 응답이 유실되면 ‘확인 필요’로 남긴다. Slack 미연결·비활성 직원과 21시 이후 처음 생긴 다음 날 방문은 off로 기록한다. 그날 행이 sent/off/missed가 된 뒤 추가한 방문에는 DM을 다시 보내지 않는다. 봇이 저녁 내내 꺼졌으면 ‘알림 누락’으로 남기고 다음 날 낡은 DM을 보내지 않는다. 고객 안내 문자·알림톡은 보류한다. [고객 통지 검토 자료](PHASE2B-RESEARCH.md#8-알림) · [구독 DM 발송](../../server/slack/subscription-notices.ts) · [Slack 봇 주기](../../server/slack/bot.ts)

**봇·MCP.** 읽기 `find_visits`는 ‘오늘’/‘이번 주(월~일)’와 상태·건수·시간대·현장 표시명·인증 상세 링크만 제공한다. 대표는 담당 필터, 직원은 본인으로 서버에서 강제한다. 새 읽기 범위 `erp:visits:read`는 연결 소유자의 새 동의가 있어야 부여한다. 기존 토큰의 `erp:read`만으로 방문 수를 새로 노출하지 않는다. 쓰기는 ‘내 수동 방문 만들기’만 열어 Slack의 본인 확인 버튼, MCP의 `erp:request`+방문 범위와 **미리보기 → 같은 직원이 ERP에서 확정**을 거친다. 겹침이나 미정 시간 충돌은 ERP 방문 등록 링크를 보여 주고 ERP 화면에서만 수락한다. 양쪽 모두 짧은 유효시간, 일회용 요청 키, 확정 직전 배정·충돌·버전을 재검사한다. 재배정·완료·보고서/설문 발송 및 그 결재는 도구 목록과 서버 명령 모두에서 제외한다. 승인 알림 링크를 눌러 ERP로 이동할 수 있다. [Slack 확인](../../server/slack/confirmations.ts) · [MCP 입력](../../server/erp/mcp/write-input.ts) · [ERP 확정](../../server/erp/mcp/confirm.ts)

**내보내기·활동.** 방문·대상·요청·추가 작업·설문 집계의 CSV는 현재 화면의 기간·필터·행 권한 그대로 서버에서 만들고 Excel/시트용 UTF-8 BOM, 따옴표 이스케이프와 수식 시작 문자 보호를 쓴다. 기본 열은 ID·날짜·현장 표시명·상태이며 업무별 수량/금액·청구 번호 또는 응답 수/평균만 추가한다. 사진·저장 키·연락처·주소·출입 메모·토큰·설문 원문은 제외한다. 빈 집계는 ‘응답 없음’이다. 기존 활동 원장에는 생성·재배정·연기·완료·대표 결정·송달 상태·청구 연결·보관·내보내기를 주체/경로/버전/대상 ID로 남긴다. 민감한 사유 전문은 권한 있는 상세에 두고 활동에는 사유 분류만 남긴다. MCP 활동은 기존 허용 도구명·건수 형식을 지킨다.

## 7. 작업 묶음·테스트·완료 조건

앞선 묶음이 운영 중인 상태에서 순서대로 한 묶음씩 배포한다. 아직 적용하지 않은 뒤 묶음의 표·버킷·설정을 조회하지 않는다. 각 묶음은 SQL → 호환 코드 → 기존 기능 회귀 → 두 계정 인수 순이다. 해당 단계에서 실패하면 새 진입점/작업만 닫고 저장한 업무 기록을 유지한다.

| 묶음과 운영 SQL 예정 이름 | 배포 뒤 사용할 수 있는 기능 | 필수 테스트·완료 조건 |
|---|---|---|
| ① 관리 대상·일정·오늘 — `PHASE2B-01.sql` | 대상·교체 이력, 수동 방문·월/주 달력·모바일 목록, 오늘·지도·전날 DM, 필터 CSV, 봇/MCP 조회와 확인형 수동 생성. ③ 전에는 방문 결과 시각을 기록하고 보고서는 ‘도입 전’으로 표시한다. 사진 입력은 ③에서 연다. | 한 거래처의 두 현장 격리, 부분 교체 수량 보존·중복 요청, 겹침/경계/시간 미정, 연기·취소 사유, 재배정 중 동시 수정과 접근 회수, KST 자정·월/주 이동, 주소 없는 지도, CSV 수식·타인 행 제외. 360px에서 오늘 카드로 열기, DM 중복·봇 중단·연결 끊김, MCP 이전 토큰과 본인 확정 만료/재사용 차단. |
| ② 계약에서 일정 — `PHASE2B-02.sql` | 담당자가 서명 문구를 확인해 규칙 확정, 42일 채우기, 완료 시 다음 회차, 계약 상태 대조. | 자유 문구/비정기/현장 없음, 월 1·2·주 1·마지막 요일·윤년·연말·서울 자정, 휴무 충돌과 미확인 연도, 서명 전·기간 종료·해지 효력일·갱신·교체, 연기/수동 배정/취소 보존, 완료/크론 중복 호출·임대 만료·중도 실패 재개. ②가 실패해도 2A 월 초안이 생기고, ③ 없이도 기존 방문을 열 수 있어야 한다. |
| ③ 점검·사진·PDF·발송 — `PHASE2B-03.sql` | 대상별 체크, 임시 저장·완료·PDF 판, ERP 발송 결재·SMTP·Drive 사본. 설문 미포함 보고서를 독립 발송할 수 있다. | iOS/Android 세로·가로 촬영, HEIC/손상/위장 파일, 정제 전후 메타데이터·한도·연결 중단·재시도·동시 9장째, 타 현장 사진 접근 차단, 사진 없는 현장과 텍스트 복구. 한글 다쪽 PDF를 화면 렌더로 읽고 실제 크기 ≤4MiB와 메일/Drive/ERP 해시 일치. 판 변경·자기승인·재발송·중복 승인·SMTP 결과 불명·Drive 권한 철회, 옛 견적 결재/사본 회귀. |
| ④ 추가 작업·청구 — `PHASE2B-04.sql` | 방문별 유상 줄 확인, 다음 공급월 구독 초안과 연결, 예외 대조함과 건별 처리. | 12월→1월·월말·늦은 입력·일할 정액, 줄별 세액/면세 NULL, 합계 99,999/100,000원·분할/증액, 혼합 세율·16/17줄·안전정수 상한, 승인 요청된 기존 청구, 단건/무계약·해지/대체·수기 유사 건. 크론·직원 동시 실행, 거래 중단과 재시도, 연결 줄 편집·수납 배분·취소 후 이력 유지. 승인·발행 호출 0회와 양방향 ID 확인. |
| ⑤ 고객 요청·설문 — `PHASE2B-05.sql` | 요청함·방문 연결·처리/회신, 승인된 메일의 만족도와 저평점 할 일. | 전화/메일/카톡/홈페이지 중복 접수, 동일 요청 동시 방문 생성, 취소 뒤 재연결, 전화 해결·회신 누락, 타 현장 사진 차단, QR 비공개. 승인 전 링크 없음, GET/HEAD/미리보기 무상태, 만료·회수·CSRF·공유 제한·동시 POST·월 2회 방문 중 1초대·재발송 무초대·낮은 점수 할 일 딱 한 건. 미응답 분모·로그 비밀 점검. |

최종 인수는 가상 사무실 한 곳에서 대표/박근수 계정과 직원 폰, 고객 테스트 수신함으로 한다. 담당자 폰의 ‘오늘’에서 연 방문 ID가 완료 판·승인·받은 PDF·지정 폴더 사본·다음 달 초안 품목·설문 및 후속 할 일까지 이어져야 한다. 고객이 남긴 요청에서 별도의 방문을 잡고 회신 종결하는 경우도 인수에 포함한다. 실제 수행 결과는 10장의 운영 확인에 기록한다.

## 8. 데이터 관계·보관과 복구

| 원본 → 연결 | 기록의 의미 |
|---|---|
| 거래처 1:N 현장 → 대상·교체 이력·방문 | `erp_sites(id,client_id)`가 현장 기준이다. 계약을 지정한 방문은 계약의 거래처와 현장까지 일치해야 한다. 서명 시 현장 미지정인 단건 계약은 대표가 같은 거래처의 현장·근거를 확인해 방문에 그 연결을 기록한다. 원 계약은 수정하지 않는다. 현장 미지정 정기 계약은 자동 생성 대상에서 제외한다. |
| 2A 계약 → 구독 조건 → 확정 규칙 판 → 자동 방문 | 원문·기간·확정자와 회차를 역추적한다. 수동 방문은 계약이 선택이며 회차 키가 없다. 하나의 방문은 한 명에게 배정되고 일정 변경 시 이전 값·변경자는 활동에 남는다. 2C 품목은 추후 대상 ID를 FK로 참조한다. |
| 방문 → 점검 → 보고서 판 → 결재 → 송달 / 드라이브 사본 | 같은 판을 보낸 증거는 판 번호·해시·수신처 스냅숏·결재 ID·송달 결과다. Drive는 문서별 사본이다. 사진을 교체하거나 대상이 보관돼도 승인된 PDF는 보관 기간 동안 복원할 수 있다. |
| 방문 → 추가 작업 → 1B 청구 | 각 줄은 한 청구 내 한 위치로 한 번 배부된다. 같은 정액 청구의 월 출처는 `erp_contract_bills` 한 건, 실제 추가비 출처는 각 줄이다. 청구 상태·취소·발행 결과는 1B에서 읽는다. |
| 현장 → 요청 → 방문 이력 / 방문 → 설문 | 현재 방문 외에 취소·재배정 전 연결을 남긴다. 설문 응답 주체는 초대 보유자이며 고객 본인 확인을 뜻하지 않는다. 응답자 주소·기기·GPS 수집은 하지 않는다. |

**업무상 보관 기본값(사용자 검토 대기).** 직원의 ‘보관’은 목록에서 접는 동작이다. 취소·연기·교체·정정 때 원 행을 삭제하지 않는다. 보관 기간은 아래 운영 제안이며, 계약별 증빙 보존 요구와 회사 개인정보 고지를 대표가 ③·⑤ 개방 전에 대조한다. 마감일·분쟁 보존 사유·해제일·파기 결과를 기록한다.

| 자료 | 기산점·기본값 | 만료·복구 |
|---|---|---|
| 위치·사진 원본·임시 파일 | 단말 GPS/EXIF·원본은 ERP 영구 저장 0일. 서버 임시 전송물은 정제 즉시 폐기, 미완료 예약은 24시간 후 장수에서 제외하고 25시간 후 첫 정리에서 회수한다. 지도는 기존 현장 주소만 사용한다. | 임시 키·캐시·썸네일도 회수한다. 열람 로그에 GPS·원본 키·사진을 남기지 않는다. |
| 정제된 개별 사진 | 방문 사진은 완료/취소부터 1년, 요청 사진은 종결부터 1년, 대상 대표 사진은 교체/보관부터 1년. 진행 중인 기록은 연 1회 용도 검토. | 객체·미리보기·작업 큐 사본을 제거하고 `purged_at`·해시·파기 결과를 남긴다. 사진이 포함된 고객 PDF의 보관 기한은 아래와 같이 별도로 안내한다. |
| 점검·고객용 보고서/PDF·송달 근거 | 계약 종료(무계약은 방문 완료) 후 3년 제안. 계약·증빙에서 더 긴 기한을 정하면 근거와 종료일을 지정한다. | 소유자 전용 파기 함수가 기한과 보존 보류를 확인한다. 저장된 Drive 사본은 ‘보관 만료 — 드라이브에서 직접 삭제’로 남긴다. 접근을 먼저 차단하고 만료된 PDF·내용·수신처가 남은 스냅숏/메일 큐와 조직 관리 Drive 사본을 함께 점검한다. 합의된 보존 예외와 이미 전달한 고객 사본을 구분한다. 결재 원본 불변 트리거 때문에 1B/2A 원장을 일괄 수정하지 않도록 9장의 수신처 보관 방식을 쓴다. |
| 요청 본문·회신 및 설문 자유 의견 | 종결/응답 후 1년, 링크 7일, 운영 로그에는 원문 없음. 식별 가능한 메모의 만료일을 별도로 둔다. | 의견·요청 본문·회신 연락처를 제거하고 재식별되지 않는 집계/상태만 남긴다. 1~2점 후속 업무에도 의견 전문을 복사하지 않는다. |
| 전날 방문 DM 처리 기록 | `erp_visit_reminders`는 담당 직원·대상 날짜당 한 행을 영구 보관한다. | 전송 결과와 시각만 남기며 시도 횟수가 적은 직원부터 처리한다. 미발송이 확인된 오류만 네 번까지 시도하고 불명확한 응답은 확인 필요로 남긴다. |
| 방문/교체 이력·청구 근거·백업 | 운영 목록은 보관/복원, 1B 청구 및 2A 서명 원본은 각 단계의 기간·접근 규칙을 따른다. 2B 파기가 그 원장을 변경하지 않는다. | 백업은 조직 백업 주기를 확인해 파기 기한을 따로 기록한다. 복원 시 만료·파기 대장을 재적용하고 테스트 복구본의 사진/PDF 해시·배부 ID·접근 권한을 확인한 뒤 공개한다. |

## 9. 운영 DB 변경 SQL 초안과 반영 규칙

아래 SQL은 핵심 FK·열·제약을 검토하기 위한 초안이다. ①의 운영 실행본은 [PHASE2B-01.sql](PHASE2B-01.sql)이다. 이후 묶음의 SQL 파일은 각 구현 때 만든다. 운영 실행본에는 표별 생성/수정 시각·행위자·버전, 아래 명시한 상태 전이·보호 트리거·권한 검사까지 넣는다. 금액은 원 단위 정수, 날짜는 서울 달력의 `date`, 사건 시각은 `timestamptz`다. 프로젝트 `simda`의 기존 서버 역할 `simda_app`으로만 적용한다. [1A 9장](PHASE1A-DESIGN.md) · [기존 행·잠금 행 검사](PHASE2A-04.sql) · [Drive 소유자·권한 검사](PHASE2A-05.sql)

운영 적용 전 담당자는 `PHASE2B-01.sql` 마지막 `COMMIT`을 `ROLLBACK`으로 바꾼 리허설 사본을 한 거래로 실행해 검사 결과를 확인한다. 적용 전에는 방문·관리 대상 API가 ‘준비 중’을 반환하고, 기존 오늘·현장 상세에서 해당 칸을 숨긴다. 봇은 빈 알림 결과를 받고 MCP 동의 화면은 방문 범위를 숨긴다.

### ① 현장 관리 대상·방문·배정·알림 — PHASE2B-01.sql

```sql
ALTER TABLE public.erp_contracts ADD CONSTRAINT erp_visit_contract_client_pair UNIQUE(id,client_id);
CREATE TABLE public.erp_site_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), site_id uuid NOT NULL REFERENCES public.erp_sites(id),
  kind text NOT NULL CHECK(kind IN ('plant','pot','equipment')), name text NOT NULL CHECK(btrim(name)<>''),
  quantity integer NOT NULL CHECK(quantity>=0), location text, installed_on date,
  state text NOT NULL CHECK(state IN ('normal','watch','replace','retired')),
  version integer NOT NULL DEFAULT 1, archived_at timestamptz,
  CHECK(state='retired' OR quantity>0), UNIQUE(id,site_id)
);
CREATE TABLE public.erp_visits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), client_id uuid NOT NULL, site_id uuid NOT NULL,
  contract_id uuid, site_confirmed_by uuid REFERENCES public.erp_staff(id), site_confirm_reason text,
  assigned_to uuid NOT NULL REFERENCES public.erp_staff(id), purpose text,
  creation_key uuid NOT NULL UNIQUE, input_hash text NOT NULL, created_by uuid REFERENCES public.erp_staff(id),
  due_on date, starts_at time, ends_at time, state text NOT NULL DEFAULT 'scheduled'
    CHECK(state IN ('scheduled','done','cancelled','missed','postponed')),
  reason text, actual_on date, completed_at timestamptz, completed_by uuid REFERENCES public.erp_staff(id),
  follows_visit_id uuid REFERENCES public.erp_visits(id), manual_override boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1 CHECK(version>0), archived_at timestamptz,
  FOREIGN KEY(site_id,client_id) REFERENCES public.erp_sites(id,client_id),
  FOREIGN KEY(contract_id,client_id) REFERENCES public.erp_contracts(id,client_id),
  CHECK(num_nonnulls(site_confirmed_by,site_confirm_reason) IN (0,2)),
  CHECK(due_on IS NOT NULL OR state IN ('postponed','cancelled')),
  CHECK(num_nonnulls(starts_at,ends_at)=0 OR
        (num_nonnulls(starts_at,ends_at)=2 AND due_on IS NOT NULL AND starts_at<ends_at)),
  CHECK(state NOT IN ('cancelled','missed','postponed') OR nullif(btrim(reason),'') IS NOT NULL),
  CHECK((state='done' AND num_nonnulls(actual_on,completed_at,completed_by)=3) OR
        (state<>'done' AND num_nonnulls(actual_on,completed_at,completed_by)=0)), UNIQUE(id,site_id)
);
CREATE INDEX erp_visits_today ON public.erp_visits(assigned_to,due_on,starts_at,id) WHERE archived_at IS NULL;
CREATE INDEX erp_visits_calendar ON public.erp_visits(due_on,site_id) WHERE archived_at IS NULL;
CREATE TABLE public.erp_visit_reason_history (
  visit_id uuid NOT NULL REFERENCES public.erp_visits(id), version integer NOT NULL CHECK(version>0),
  kind text NOT NULL CHECK(kind IN ('overlap','postponed','cancelled','missed','keep','separate')),
  staff_id uuid NOT NULL REFERENCES public.erp_staff(id), reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(visit_id,version,kind)
);
CREATE TABLE public.erp_asset_replacements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), site_id uuid NOT NULL, old_id uuid NOT NULL, new_id uuid NOT NULL,
  old_location text, created_at timestamptz NOT NULL DEFAULT now(),
  visit_id uuid, worked_on date NOT NULL, quantity integer NOT NULL CHECK(quantity>0), reason text NOT NULL,
  staff_id uuid NOT NULL REFERENCES public.erp_staff(id), creation_key uuid NOT NULL UNIQUE,
  CHECK(old_id<>new_id), FOREIGN KEY(old_id,site_id) REFERENCES public.erp_site_assets(id,site_id),
  FOREIGN KEY(new_id,site_id) REFERENCES public.erp_site_assets(id,site_id),
  FOREIGN KEY(visit_id,site_id) REFERENCES public.erp_visits(id,site_id)
);
CREATE TABLE public.erp_visit_reminders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), staff_id uuid NOT NULL REFERENCES public.erp_staff(id),
  visit_on date NOT NULL, state text NOT NULL CHECK(state IN ('pending','claimed','sending','sent','off','review','missed')),
  claimed_at timestamptz, attempts integer NOT NULL DEFAULT 0, result_at timestamptz, UNIQUE(staff_id,visit_on)
);
```

계약이 있으면 방문 INSERT/UPDATE 트리거가 계약 행을 확인한다. 계약에 현장이 있으면 방문 현장과 같아야 한다. 현장 없는 계약은 단건·활성 대표·비어 있지 않은 확인 사유를 모두 요구한다. 복합 FK가 두 경우 모두 같은 거래처를 강제한다. 수동 생성의 요청 키 재사용은 저장한 생성자·같은 입력 해시일 때만 성공으로 돌려준다. 관리 대상의 등록·수정·종료·교체는 관련 직원 행을 ID 순으로 잠그고 저장 직전 현장 접근을 재확인한다. 교체는 원 대상 잠금 후 수량과 당시 위치를 확인하고 새 대상·이력·수량 변경을 한 거래로 저장한다. 대상의 현장·생성 키·생성자와 교체·겹침 수락 이력은 불변이다. 활동에는 변경 분류만 남기며, 사유 전문은 방문 또는 이력 행에서 보관한다. 방문·대상 CSV 내보내기는 해당 활동 종류에 필터·건수를 기록하고, 봇 방문 조회도 조회 활동을 남긴다. 방문과 원 현장을 변경하는 우회 경로는 닫는다. ①에서 활동 종류·MCP 도구/범위·쓰기 요청의 기존 허용 목록을 이전 값을 보존해 확장하고 등록된 클라이언트에는 재동의를 요구한다. `erp_tasks`는 기존 `entity='site'`와 `event_key`를 쓸 수 있다. 민감한 상세로 가는 링크를 눌러도 새로 권한 검사를 한다. ① 배포 전 기존 MCP 조회 토큰뿐 아니라 OAuth 동의/발급, 요청 키 저장, 활동 도구명 CHECK, 봇 허용 목록과 ERP 확정 UI까지 함께 대조한다.

### ② 반복 규칙·회차 — PHASE2B-02.sql

```sql
CREATE TABLE public.erp_closed_days (closed_on date PRIMARY KEY, name text NOT NULL, recorded_by uuid NOT NULL REFERENCES public.erp_staff(id), archived_at timestamptz);
CREATE TABLE public.erp_visit_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), contract_id uuid NOT NULL REFERENCES public.erp_subscription_terms(contract_id),
  rev integer NOT NULL CONSTRAINT erp_rule_rev CHECK(rev>0), cadence text NOT NULL CONSTRAINT erp_rule_cadence CHECK(cadence IN ('weekly','biweekly','monthly-nth','manual')),
  anchor_week date, weekday integer CONSTRAINT erp_rule_weekday CHECK(weekday BETWEEN 1 AND 7), first_n integer, second_n integer,
  second_weekday integer CONSTRAINT erp_rule_second_weekday CHECK(second_weekday BETWEEN 1 AND 7),
  starts_at time, ends_at time, assigned_to uuid NOT NULL REFERENCES public.erp_staff(id),
  valid_from date NOT NULL, valid_until date, confirmed_at timestamptz NOT NULL DEFAULT now(),
  confirmed_by uuid NOT NULL REFERENCES public.erp_staff(id), source_text text NOT NULL, previous_contract_id uuid REFERENCES public.erp_contracts(id),
  CONSTRAINT erp_rule_period CHECK(valid_until IS NULL OR valid_from<=valid_until),
  CONSTRAINT erp_rule_time CHECK(num_nonnulls(starts_at,ends_at)=0 OR (num_nonnulls(starts_at,ends_at)=2 AND starts_at<ends_at)),
  CONSTRAINT erp_rule_day CHECK((cadence='manual')=(weekday IS NULL)),
  CONSTRAINT erp_rule_cadence_slots CHECK((cadence IN ('weekly','biweekly','manual') AND num_nonnulls(first_n,second_n)=0)
     OR (cadence='monthly-nth' AND first_n IS NOT NULL AND second_n IS NULL)
     OR (cadence='monthly-nth' AND num_nonnulls(first_n,second_n)=2)),
  CONSTRAINT erp_rule_second_slot CHECK((second_n IS NULL)=(second_weekday IS NULL)),
  CONSTRAINT erp_rule_ordinals CHECK(first_n IN (-1,1,2,3,4) AND second_n IN (-1,1,2,3,4)),
  CONSTRAINT erp_rule_distinct_slots CHECK(second_n IS NULL OR weekday<>second_weekday OR
    (first_n<>second_n AND NOT (4 IN (first_n,second_n) AND -1 IN (first_n,second_n)))),
  CONSTRAINT erp_rule_anchor CHECK((cadence='biweekly')=(anchor_week IS NOT NULL)),
  CONSTRAINT erp_rule_anchor_day CHECK(anchor_week IS NULL OR extract(isodow FROM anchor_week)=1),
  UNIQUE(contract_id,rev), UNIQUE(id,contract_id)
);
CREATE UNIQUE INDEX erp_visit_one_open_rule ON public.erp_visit_rules(contract_id) WHERE valid_until IS NULL;
ALTER TABLE public.erp_visits ADD COLUMN rule_id uuid, ADD COLUMN occurrence_key text, ADD COLUMN nominal_on date,
  ADD COLUMN review_reason text, ADD COLUMN assignment_review boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT erp_visit_rule_contract FOREIGN KEY(rule_id,contract_id) REFERENCES public.erp_visit_rules(id,contract_id),
  ADD CONSTRAINT erp_visit_origin CHECK(num_nonnulls(rule_id,occurrence_key,nominal_on)=0 OR
      (contract_id IS NOT NULL AND num_nonnulls(rule_id,occurrence_key,nominal_on)=3)),
  ADD CONSTRAINT erp_visit_once_per_slot UNIQUE(contract_id,occurrence_key);
CREATE TABLE public.erp_visit_occurrence_links (
  contract_id uuid NOT NULL, occurrence_key text NOT NULL, rule_id uuid NOT NULL, nominal_on date NOT NULL,
  visit_id uuid NOT NULL UNIQUE, site_id uuid NOT NULL, recorded_by uuid NOT NULL REFERENCES public.erp_staff(id),
  reason text NOT NULL, recorded_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(contract_id,occurrence_key),
  FOREIGN KEY(rule_id,contract_id) REFERENCES public.erp_visit_rules(id,contract_id),
  FOREIGN KEY(visit_id,site_id) REFERENCES public.erp_visits(id,site_id)
);
CREATE TRIGGER visit_link_fixed BEFORE UPDATE ON public.erp_visit_occurrence_links FOR EACH ROW EXECUTE FUNCTION public.erp_field_record_immutable();
CREATE TABLE public.erp_visit_generation (
  contract_id uuid PRIMARY KEY REFERENCES public.erp_subscription_terms(contract_id), introduced_on date NOT NULL,
  covered_until date, attempted_at timestamptz
);
CREATE INDEX erp_visit_generation_queue ON public.erp_visit_generation(attempted_at,contract_id);
```

대표의 유지·별도 생성 사유는 방문 사유 이력에, 기존 방문 연결 사유는 회차 연결 원장에 보관한다. 활동 목록에는 처리 종류를 표시한다.

`-1`은 마지막 요일이다. 동일 계약 규칙 유효 구간의 중첩과 달력상 같은 날짜 두 번은 계약 잠금 안에서 검증한다. 기간 종료 외에 이미 확정된 규칙 판을 수정하지 않는다. [운영 SQL](PHASE2B-02.sql)은 도입일·보충한 구간의 끝·마지막 시도 시각을 계약별 `erp_visit_generation`에 기록한다. 대표가 선행 방문을 새 회차에 연결하면 `erp_visit_occurrence_links`에 회차·원예정일·기존 방문·확인자·근거를 남긴다. ① 수동 방문에는 새 세 칸 모두 NULL이며 임의 회차를 채우지 않는다.

### ③ 점검·사진·보고서·발송 결재 — PHASE2B-03.sql

운영자는 ①·② 적용을 확인하고 아래 SQL 전체를 한 거래로 리허설한 뒤 반영한다. 기존 결재 행 대조와 권한 검사가 모두 통과한 후 배포한다. 서명 유지 크론에서 사진·보고서 보관 기간과 드라이브 사본을 점검한다. [③ 운영 SQL](PHASE2B-03.sql)

```sql
CREATE TABLE public.erp_visit_checks (
  visit_id uuid PRIMARY KEY REFERENCES public.erp_visits(id), items jsonb NOT NULL CHECK(jsonb_typeof(items)='array'),
  internal_note text, customer_note text, no_photo_reason text, version integer NOT NULL DEFAULT 1,
  saved_by uuid NOT NULL REFERENCES public.erp_staff(id), saved_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.erp_field_photos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), site_id uuid NOT NULL REFERENCES public.erp_sites(id),
  visit_id uuid, asset_id uuid, object_key text NOT NULL UNIQUE, report_object_key text NOT NULL UNIQUE,
  state text NOT NULL CHECK(state IN ('reserved','ready','failed','purging','purged')),
  sha256 text, bytes integer CHECK(bytes BETWEEN 1 AND 524288), caption text,
  report_sha256 text, report_bytes integer CHECK(report_bytes BETWEEN 1 AND 524288),
  include_in_report boolean NOT NULL DEFAULT false, released_at timestamptz, request_key uuid NOT NULL,
  created_by uuid NOT NULL REFERENCES public.erp_staff(id), created_at timestamptz NOT NULL DEFAULT now(),
  retain_until date, purged_at timestamptz, archived_at timestamptz,
  CONSTRAINT erp_photo_parent_2b03 CHECK(num_nonnulls(visit_id,asset_id)=1),
  FOREIGN KEY(visit_id,site_id) REFERENCES public.erp_visits(id,site_id),
  FOREIGN KEY(asset_id,site_id) REFERENCES public.erp_site_assets(id,site_id),
  CHECK(state<>'ready' OR (num_nonnulls(bytes,sha256,report_bytes,report_sha256)=4
    AND sha256 ~ '^[0-9a-f]{64}$' AND report_sha256 ~ '^[0-9a-f]{64}$'))
);
CREATE UNIQUE INDEX erp_photo_active_key ON public.erp_field_photos(request_key) WHERE state IN ('reserved','ready');
CREATE INDEX erp_photo_key_history ON public.erp_field_photos(request_key);
CREATE TABLE public.erp_visit_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), visit_id uuid NOT NULL REFERENCES public.erp_visits(id),
  rev integer NOT NULL CHECK(rev>0), drive_requested boolean NOT NULL DEFAULT false, content jsonb, pdf bytea CHECK(octet_length(pdf) BETWEEN 1 AND 4194304),
  sha256 text NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'), retain_until date, purged_at timestamptz,
  created_by uuid NOT NULL REFERENCES public.erp_staff(id), created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(visit_id,rev), UNIQUE(id,visit_id), CHECK((purged_at IS NULL)=(pdf IS NOT NULL) AND sha256 IS NOT NULL)
);
ALTER TABLE public.erp_approvals ADD COLUMN visit_report_id uuid REFERENCES public.erp_visit_reports(id),
  ADD CONSTRAINT erp_approval_report_pair UNIQUE(visit_report_id,id),
  ADD CONSTRAINT erp_approval_request_2b CHECK(
    num_nonnulls(bill_id,withdrawal_id,quote_revision_id,visit_report_id)=1
    AND target_version>0 AND jsonb_typeof(snapshot)='object' AND (
      (kind='visit_report_send' AND visit_report_id IS NOT NULL AND snapshot_total=0) OR
      (snapshot_total BETWEEN 1 AND 9007199254740991 AND (
        (kind='tax_invoice_issue' AND bill_id IS NOT NULL) OR
        (kind='payple_withdrawal' AND withdrawal_id IS NOT NULL) OR
        (kind='quote_send' AND quote_revision_id IS NOT NULL))))) NOT VALID;
ALTER TABLE public.erp_approvals VALIDATE CONSTRAINT erp_approval_request_2b;
ALTER TABLE public.erp_approvals DROP CONSTRAINT erp_approval_request_v3;
CREATE UNIQUE INDEX erp_report_pending ON public.erp_approvals(visit_report_id)
  WHERE kind='visit_report_send' AND state IN ('pending','approved');
CREATE TABLE public.erp_visit_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), report_id uuid NOT NULL, approval_id uuid UNIQUE NOT NULL,
  mode text NOT NULL CHECK(mode IN ('smtp','manual')), message_id text UNIQUE,
  state text NOT NULL CHECK(state IN ('pending','sending','accepted','manual_done','failed','review','off')),
  attempts integer NOT NULL DEFAULT 0, claimed_at timestamptz, result_at timestamptz, error_class text,
  FOREIGN KEY(report_id,approval_id) REFERENCES public.erp_approvals(visit_report_id,id)
);
CREATE TABLE public.erp_visit_drive_copies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), report_id uuid NOT NULL REFERENCES public.erp_visit_reports(id),
  connection_id uuid NOT NULL REFERENCES public.erp_drive_connections(id), folder_id text NOT NULL, file_id text,
  sha256 text NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'),
  state text NOT NULL CHECK(state IN ('pending','uploading','stored','review','paused')),
  attempts integer NOT NULL DEFAULT 0, next_at timestamptz NOT NULL DEFAULT now(), checked_at timestamptz, error_class text,
  UNIQUE(report_id,connection_id,folder_id), UNIQUE(connection_id,file_id),
  CHECK(state NOT IN ('stored','uploading') OR file_id IS NOT NULL)
);
```

점검 JSON은 입력 시 대상 ID·스냅숏·정해진 체크 항목·결과·누락 사유의 스키마 판까지 검사한다. 같은 현장 대상만 허용하고 예상 버전으로 동시 편집을 막는다. 대상 대표 사진은 `asset_id`별 현재 대표 한 장을 고유 색인으로, 방문 사진 장수는 방문 잠금과 예약 수로 제한한다. 사진에 점검 대상을 표시하려면 점검 항목에 같은 방문 사진 ID를 연결한다. 각 사진의 서버 할당 기본 키에서 보관용·보고서용 비공개 Blob 키를 구분하며 양쪽 바이트·해시를 검사한다.

보고서는 PDF 생성 전 판을 저장할 수 있다. 최초 PDF/해시 설정 후에는 덮어쓰기를 막고, 발송 승인 시 두 값 모두 있어야 한다. 결재의 `snapshot_total=0`은 비금전 발송으로 집행할 금액이 0원이라는 뜻이며 보고서 결재에서는 금액 칸을 표시하지 않는다. 기존 금전 결재의 양수 제약·원장 행은 그대로 유지한다. 수신 스냅숏은 아래 별도 표의 동결 행이다. 원장 `snapshot`에는 대상 ID·판·PDF 해시·전달 방식·수신 스냅숏 ID와 내용 다이제스트를 넣고 승인 화면에서 원본과 대조한다. 읽기/파기 권한을 분리해 과거 결재에 평문 수신 주소가 무기한 복제되는 일을 피한다.

```sql
CREATE TABLE public.erp_visit_recipients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), report_id uuid NOT NULL REFERENCES public.erp_visit_reports(id),
  recipient text, reply_to text, subject text, include_survey boolean NOT NULL DEFAULT false,
  fingerprint text NOT NULL, verified_by uuid NOT NULL REFERENCES public.erp_staff(id),
  verified_at timestamptz NOT NULL DEFAULT now(), purged_at timestamptz, UNIQUE(id,report_id)
);
ALTER TABLE public.erp_approvals ADD COLUMN visit_recipient_id uuid,
  ADD CONSTRAINT erp_report_recipient_fk FOREIGN KEY(visit_recipient_id,visit_report_id)
    REFERENCES public.erp_visit_recipients(id,report_id),
  ADD CONSTRAINT erp_report_recipient_present CHECK((visit_report_id IS NULL)=(visit_recipient_id IS NULL));
```

신규 두 결재 FK 교체를 금지하는 트리거, 수신처·내용 동결과 만료 파기의 제한 경로, ⑤ 사본과 같은 불변 대상·영구 파일 ID 보호 트리거를 추가한다. 일반 수정 권한으로 파기할 수 없게 한다. 재발송은 새 수신 스냅숏/승인이다. 작업 중 장애는 송달 또는 Drive 사본만 재대조한다.

### ④ 방문 추가 작업과 청구 줄 — PHASE2B-04.sql

운영 파일은 ③ 뒤에 한 거래로 적용한다. 적용 전후 기존 방문·청구·계약 출처·활동 행을 대조한다. [④ 운영 SQL](PHASE2B-04.sql)

확정·배부 시 방문 전체 줄을 잠그고 판·합계·대표 기준을 재검사한다. 멱등성의 최종 근거는 한 줄 한 `bill_id`와 배부 후 원 금액·출처·순번 수정 금지 트리거다. 청구 상태·줄 변경 경로 모두에서 연결 줄 보존을 검사한다. 보충 초안에도 같은 검사를 적용한다. 정정 줄은 원 줄 링크와 대표 사유를 요구하고 원 청구 취소/대조를 확인한다. 새 월별 정액 출처를 추가하지 않는다. 추가 작업 표에는 생성·확인·배부 시각을 기록하고 별도의 수정 시각은 두지 않는다.

### ⑤ 요청·설문 — PHASE2B-05.sql

```sql
CREATE TABLE public.erp_service_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), site_id uuid NOT NULL, client_id uuid NOT NULL,
  assigned_to uuid NOT NULL REFERENCES public.erp_staff(id), created_by uuid NOT NULL REFERENCES public.erp_staff(id),
  received_at timestamptz NOT NULL DEFAULT now(), channel text NOT NULL CHECK(channel IN ('phone','email','kakao','web')),
  source_id text, creation_key uuid NOT NULL UNIQUE, body text,
  priority text NOT NULL CHECK(priority IN ('normal','urgent')),
  state text NOT NULL CHECK(state IN ('received','scheduled','resolved','closed')),
  result text, reply_via text, replied_at timestamptz, replied_by uuid REFERENCES public.erp_staff(id),
  close_reason text, previous_id uuid REFERENCES public.erp_service_requests(id), purged_at timestamptz,
  version integer NOT NULL DEFAULT 1, archived_at timestamptz, UNIQUE(channel,source_id), UNIQUE(id,site_id),
  FOREIGN KEY(site_id,client_id) REFERENCES public.erp_sites(id,client_id)
);
CREATE TABLE public.erp_request_visits (
  request_id uuid NOT NULL, visit_id uuid NOT NULL, site_id uuid NOT NULL,
  linked_at timestamptz NOT NULL DEFAULT now(), released_at timestamptz,
  PRIMARY KEY(request_id,visit_id), FOREIGN KEY(request_id,site_id) REFERENCES public.erp_service_requests(id,site_id),
  FOREIGN KEY(visit_id,site_id) REFERENCES public.erp_visits(id,site_id)
);
CREATE UNIQUE INDEX erp_request_one_visit ON public.erp_request_visits(request_id) WHERE released_at IS NULL;
ALTER TABLE public.erp_field_photos ADD COLUMN service_request_id uuid,
  ADD CONSTRAINT erp_photo_request_fk FOREIGN KEY(service_request_id,site_id) REFERENCES public.erp_service_requests(id,site_id),
  ADD CONSTRAINT erp_photo_parent_2b05 CHECK(num_nonnulls(visit_id,asset_id,service_request_id)=1) NOT VALID;
ALTER TABLE public.erp_field_photos VALIDATE CONSTRAINT erp_photo_parent_2b05;
ALTER TABLE public.erp_field_photos DROP CONSTRAINT erp_photo_parent_2b03;
CREATE TABLE public.erp_visit_surveys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), visit_id uuid NOT NULL, report_id uuid NOT NULL, approval_id uuid NOT NULL UNIQUE,
  contract_id uuid REFERENCES public.erp_subscription_terms(contract_id), visit_month date CHECK(extract(day FROM visit_month)=1),
  state text NOT NULL CHECK(state IN ('reserved','released','open','answered','expired','revoked')),
  token_hash text UNIQUE CHECK(token_hash ~ '^[0-9a-f]{64}$'), expires_at timestamptz,
  score smallint CHECK(score BETWEEN 1 AND 5), comment text CHECK(length(comment)<=200), answered_at timestamptz,
  task_id uuid UNIQUE REFERENCES public.erp_tasks(id), purged_at timestamptz,
  FOREIGN KEY(report_id,visit_id) REFERENCES public.erp_visit_reports(id,visit_id),
  FOREIGN KEY(report_id,approval_id) REFERENCES public.erp_approvals(visit_report_id,id),
  CHECK((contract_id IS NULL)=(visit_month IS NULL)),
  CHECK(state<>'open' OR (token_hash IS NOT NULL AND expires_at IS NOT NULL)),
  CHECK((state='answered')=(score IS NOT NULL) AND (score IS NULL)=(answered_at IS NULL))
);
CREATE UNIQUE INDEX erp_survey_one_visit ON public.erp_visit_surveys(visit_id) WHERE state<>'released';
CREATE UNIQUE INDEX erp_survey_recurring_month ON public.erp_visit_surveys(contract_id,visit_month)
  WHERE contract_id IS NOT NULL AND state<>'released';
```

`contract_id,visit_month`는 정기방문의 실제 계약·완료한 서울 방문월에서 서버가 파생하고 저장 전 잠금 검사/트리거로 일치를 강제한다. 단건·무계약은 둘 다 NULL이다. 슬롯 해제는 미발송 예약의 철회만 허용한다. 공개 POST는 유효기간과 미소비 상태를 조건에 넣어 점수·응답 시각·후속 할 일을 원자적으로 기록한다. 예전 응답은 다시 열지 않는다. 수신 거부는 현장과 정규화한 수신 주소의 서버 비밀키 기반 지문을 고유 키로 두고, 기록자·신청일·해제 근거를 보관하는 ⑤ 전용 표를 추가한다. 상태 변경 이력을 보존한다. 속도 제한 종류는 기존 공유 카운터의 허용값을 확장한다. 접수 상태와 열려 있는 방문 연결, 완료 결과/회신자/시각 조건도 같은 거래에서 검사한다.

### 묶음마다 확인할 소유자·RLS·기존 행 불변

1. 각 파일은 단일 `BEGIN … COMMIT`. 연결 대상 프로젝트와 `current_user='simda_app'`를 확인한다. 테이블명을 `public.`으로 한정한다. 배포 전 Drizzle 선언의 `drizzle-kit export --dialect postgresql --schema shared/erp-schema.ts`와 검토한 추가분을 대조한다. `drizzle-kit push`·관리자 `apply_migration`·기존 행 소급 채우기는 사용하지 않는다.
2. 2A 04·05 방식대로 영향받는 기존 표를 고정 순서로 `SHARE ROW EXCLUSIVE` 잠금 후 전/후 행 수를 대조한다. 참조/제약을 바꾸는 기존 표에는 아래처럼 **동일 기본키·기존 열 값 전부**를 임시 스냅숏과 양방향 대조한다. 새 NULL 열만 비교에서 제외한다. 업무 내용·금액·서명 PDF·구독 원문·월별 출처·기존 토큰 범위가 달라지면 예외로 롤백한다. 새 업무 표는 최초 반영 시 0행이다.
3. 제약 확장은 이전 허용값을 모두 포함해 새 이름으로 `ADD … NOT VALID → VALIDATE → DROP 기존 CHECK` 순으로 한다. 기존 FK·배부 원장의 고유 키를 제거하지 않는다. 모든 표 RLS 활성·정책 0, `PUBLIC, anon, authenticated` 표/열 권한 회수. 함수의 EXECUTE·도입한 시퀀스 권한도 확인한다. 공개 설문도 서버의 제한된 명령만 경유한다.
4. 업무 원장은 DELETE·TRUNCATE를 막는다. 만료 파기는 본문/바이트·개인정보만 정해진 경로로 비우고 ID·해시·파기 기록을 남긴다. 2A의 기존 잠금 행/만료용 임시 자료에 영구 보관 트리거를 씌우지 않는다. 제약·권한·전후 비교 결과를 확인한 뒤에만 커밋한다. 적용 실패 시 SQL을 롤백, 앱 실패 시 호환되는 이전 앱으로 복귀하고 이미 저장한 2B 행·사본을 보존한다. 실행과 운영 배포는 별도 사용자 검토 뒤 진행한다.

다음은 ③ 결재 원장의 기존 열 검사 예다. 잠금 직후 임시 표를 만들고 DDL 뒤 같은 거래에서 검사한다. 대상 표와 새 열 목록은 각 파일에 명시한다.

```sql
-- BEGIN 직후
DO $$ BEGIN
  IF current_user<>'simda_app' THEN RAISE EXCEPTION 'simda_app 연결 필요'; END IF;
END $$;
LOCK TABLE public.erp_approvals IN SHARE ROW EXCLUSIVE MODE;
CREATE TEMP TABLE approval_before ON COMMIT DROP AS SELECT id,to_jsonb(a) AS row_value FROM public.erp_approvals a;
-- ③ DDL 뒤, COMMIT 전
DO $$ BEGIN
  IF EXISTS (
    SELECT FROM approval_before b FULL JOIN public.erp_approvals a ON a.id=b.id
    WHERE a.id IS NULL OR b.id IS NULL OR
      (to_jsonb(a)-'visit_report_id'-'visit_recipient_id') IS DISTINCT FROM b.row_value
  ) THEN RAISE EXCEPTION '기존 결재 행 변경'; END IF;
END $$;
```

운영 SQL의 권한 검사는 04·05처럼 대상 표 전체를 순회한다. 아래의 방문 표 예를 각 묶음의 신설 표와 영향받는 기존 표 목록에 적용한다. 기존 표는 권한이 달라졌으면 자동 보정하지 않고 중단한다.

```sql
ALTER TABLE public.erp_visits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.erp_visits FROM PUBLIC,anon,authenticated;
DO $$ DECLARE t regclass := 'public.erp_visits'::regclass; r text; p text; BEGIN
  IF NOT EXISTS(SELECT FROM pg_class WHERE oid=t AND relrowsecurity AND pg_get_userbyid(relowner)='simda_app')
     OR EXISTS(SELECT FROM pg_policy WHERE polrelid=t) THEN RAISE EXCEPTION '소유자/RLS 검사 실패 %',t; END IF;
  FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
    FOREACH p IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
      IF has_table_privilege(r,t,p) THEN RAISE EXCEPTION '표 권한 % % %',t,r,p; END IF;
    END LOOP;
    FOREACH p IN ARRAY ARRAY['SELECT','INSERT','UPDATE','REFERENCES'] LOOP
      IF has_any_column_privilege(r,t,p) THEN RAISE EXCEPTION '열 권한 % % %',t,r,p; END IF;
    END LOOP;
  END LOOP;
END $$;
```

## 10. 기본값·사용자 준비·운영 확인

### 기본값(사용자 검토 대기)

아래 값은 대표와 박근수가 시범 현장에서 한 번에 검토할 추천값이다. 실제 서명 조건·현장 촬영 허용·고객 수신 주소는 직원이 건별로 확인한다.

| 항목 | 추천 기본값 | 상태 |
|---|---|---|
| 오늘·달력·배정 | 서울 날짜, 주 시작 월요일. 폰 날짜별 목록·PC 월/주. 계약 담당 1명을 제안하고 대표가 재배정. 시간 겹침은 경고 뒤 사유 확인 | 사용자 검토 대기 |
| 반복 | 주 1회/월 2회/월 1회/비정기. 월 2회는 첫째·셋째 같은 요일을 제안. 주차·요일·시간대·적용일 담당 확정 전 0건 | 사용자 검토 대기 |
| 생성·휴일 | 앞으로 42일, 매일 09시대 구독 크론과 규칙 확정/완료 시 보충. 휴무는 원일 표시 후 담당 조정. 확인되지 않은 해는 경고 | 사용자 검토 대기 |
| 알림 | 전날 18~21시 KST에 다음 날 방문이 있는 직원에게 Slack DM 한 번. 일정 변경은 ERP 링크에 즉시 반영 | 사용자 검토 대기 |
| 사진·PDF | 방문 8장, 요청 3장, 대상 대표 1장. 원본 12MiB/50MP, 보관용 긴 변 1,600px/512KiB 이하. 고객 포함 기본 해제, 사진 금지 사유 허용. 고객 PDF ≤4MiB | 사용자 검토 대기 |
| 발송·Drive | 현장 업무 수신자 한 명 명시 확인. 대표 ERP 결재, 자기승인 사유 필수, 재발송 새 승인. 승인된 수신자/파일 기준. 팀 폴더 명시 선택, 미선택은 ERP 보관 | 사용자 검토 대기 |
| 추가 작업 | 실제 방문의 다음 공급월, 방문 유상 줄 세액 포함 합계 100,000원 이상 대표 확인. 다른 세율·17번째 줄·잠긴 청구·종료 계약은 대조 목록 | 사용자 검토 대기 |
| 고객 요청 | 일반/긴급 두 단계. 전화·메일·카톡·홈페이지는 직원 접수. 현장 QR 공개 접수 꺼짐. 기존 방문 연결 우선 | 사용자 검토 대기 |
| 만족도 | 승인된 SMTP 보고서 메일에 별점 1~5 + 선택 의견 200자. 방문당 한 번·정기 계약당 방문월 한 번, 7일 유효, 1~2점 대표 후속, 재촉 발송 없음 | 사용자 검토 대기 |
| 접근·내보내기 | member 자기 배정, owner 전체. CSV는 현재 필터와 행 권한을 적용. 봇 쓰기는 본인 확인, MCP 쓰기는 ERP 확정, 외부 발송은 ERP만 | 사용자 검토 대기 |
| 보관 | GPS·정제 전 원본 영구 저장 0일, 미완료 예약 24시간, 고아 정리 25시간 이후, 개별 사진·요청/의견 1년, 보고서 증빙은 계약 종료 후 3년(무계약은 방문 완료 후). 계약상 보존 보류 해제 후 파기 | 사용자 검토 대기 |

### 사용자가 준비할 일과 미설정 시 동작

| 주체 | 시범 운영 준비 | 준비 전 동작 |
|---|---|---|
| 대표·박근수 | 대표/직원 계정과 개인 Slack DM 연결을 확인하고, 시범 거래처·서로 다른 지점 두 곳·주소·담당을 고른다. 실제 현장 대상과 촬영/반출 가능한 위치를 표시한다. | 수동 일정·직원 ‘오늘’ 사용 가능. 주소 없음·DM 꺼짐·사진 미허용 상태를 각각 표시한다. |
| 계약 담당 | 서명 문구와 요일·주차·시간대·휴일 처리 합의를 확인하고, 기존 노션/개인 달력의 예정 회차와 미리보기 결과를 대조한다. 월 2회와 격주를 개별 확인한다. | 기존 약정은 읽을 수 있고 수동 방문은 잡을 수 있다. 자동 일정은 규칙 확정 후 시작한다. |
| 대표 | 현장별 보고서 수신처·회신 주소·설문 허용 여부·보관 예외, 시범용 SMTP 수신함, 회사 Drive 계정·쓰기 가능한 폴더를 정한다. | 점검·ERP PDF를 저장한다. 수신처/결재 미확인은 발송 대기, Drive 미연결은 ERP 보관이다. |
| 대표·청구 담당 | 10만원 기준, 고객별 추가비 정산 월·과세 구분·증빙 요구를 검토하고 시험용 정액과 화분 교체 한 건을 대조한다. | 확인 전 추가 작업은 미배부. 권한 없는 직원은 확정·발행할 수 없다. |
| 대표 | 기존 홈페이지·메일·카톡 중 누가 접수하는지, 긴급/저평점 담당과 업무일 달력, 보존 예외·파기 책임자를 정한다. | 직원 접수와 수동 회신을 사용한다. QR은 꺼져 있고 수신 거부 고객에게는 설문을 제안하지 않는다. |

### 조사 반영 완료

| 주제 | 채택한 방식 |
|---|---|
| 사진 저장·폰 처리 | Pro 비공개 Blob 새 저장소와 ERP 전용 접두사·명시 토큰, 폰에서 보관/보고서 JPEG 두 벌, 사진별 같은 키 재전송 |
| PDF | pdfkit 0.21.0에 1024px JPEG 직접 삽입, 최종 4MiB 검사 |
| 화면·지도 | CSS grid 월·주, 폰 목록, 날짜 변경 창, 인코딩한 주소로 카카오맵·네이버 지도 웹 링크 두 개 |
| 반복·휴무 | date-fns 3.6.0의 weekly/biweekly/monthly-nth, holidays-kr 5.2027.2와 수동 휴무 표, 앞 영업일 제안 |
| 고객 접점 | QR 꺼짐, 직원 접수. 설문은 이름·연락처 없이 POST 제출, 정기 월 1회 |
| 고객 통지 | 전날 직원 Slack DM. 고객 알림톡·문자는 보류. [판단 자료 8장](PHASE2B-RESEARCH.md#8-알림) |

조사 결과와 실험 조건은 [2B 조사서](PHASE2B-RESEARCH.md)에 있다. 사진 저장은 접두사를 붙인 전용 토큰, 휴일은 설치한 패키지, 지도는 양쪽 웹 링크를 적용한다.

### 운영 확인

알려진 2B 표가 없을 때만 준비 중으로 표시하고 프로세스에서 한 번 경고한다. 반영 리허설에서는 만료·보존 보류 표본으로 소유자의 파기 함수 직접 호출과 일반 UPDATE 차단, 저장된 Drive 사본의 수동 삭제 안내를 함께 확인한다.

운영자는 `PHASE2B-01.sql`과 `PHASE2B-02.sql`을 순서대로 먼저 반영하고 검사 결과를 확인한 뒤 앱을 배포한다(SQL 먼저, 배포 나중). 회사 휴무 표를 준비하는 동안 달력은 공휴일 패키지를 사용하고 계약 규칙과 크론 방문 단계는 준비 중으로 둔다.

| 시점·담당 | 확인할 것 | 통과 기준 / 실패하면 보이는 상태 |
|---|---|---|
| 매년·대표/운영자 | 다음 해 자료가 담긴 공휴일 패키지를 갱신하고 노동절·제헌절·대체공휴일을 확인한다. ②부터 회사 휴무·임시휴일도 대조한다. | 미지원 연도는 공휴일 미확인으로 표시하고 토·일 표시는 유지한다. |
| 각 묶음 전·개발/운영자 | 격리된 복사본에 해당 번호 SQL과 이전·다음 앱 조합 점검 | 기존 행 전후 일치, 표 소유자·RLS·권한·조회 정책 전부 일치, 기존 서명/월정액/결재/봇 실행 성공. 불일치 시 커밋하지 않는다. |
| ①·대표/박근수 | 같은 날 두 현장을 배정하고 한 건을 이동, 저녁 DM 수신·다음 날 ‘오늘’과 대조 | 각자 자기 일정만 보이고 타인 상세·CSV가 차단된다. DM 누락은 확인할 수 있으며 ERP에서 일정은 읽힌다. |
| ②·개발/담당 | 현재 네 크론의 배포 등록과 실행 예산, 42일 생성 중단 후 재실행, 봇 저녁 가동 | 서명 기간 밖·중복 회차 0건, 2A 월 청구 정상. 실패 계약은 별도 할 일 및 수동 재생성. |
| ③·직원 폰/개발 | 비공개 저장·JPEG/HEIC·GPS 제거, 네트워크 전환, 큰 사진과 드문 한글 PDF, 병원/법무법인의 고객 포함 선택 | 승인한 사진만 PDF에 보이고 4MiB 이내, 실패 사진과 정정 판이 구분된다. 조건 미충족 시 사진 또는 발송만 대기. |
| ③·대표 | 자기승인/타인 승인 후 실제 테스트 메일과 지정한 Drive 사본을 내려받고 ERP 해시와 대조 | 접수·수신함 도착·사본 저장 결과를 구분해 기록. SMTP 결과 불명은 중복 전송 없이 확인 대기. |
| ④·대표/청구 담당 | 12월 작업→1월 정액, 다른 세율·16줄 초과·취소 건을 기존 원장과 대조 | 금액·세액·번호·출처 일치, 실제 발행 전에는 초안 표시, 미배부액의 사유가 보인다. |
| ⑤·대표/고객 테스트 계정 | ‘잎이 노래요’ 접수/방문/회신 후 초대 메일 1통으로 별점 제출, 링크 재열기 | 월 상한 1건, GET 무상태, 2점 후속 1건, 보고서 또는 타 고객 정보 노출 0건. |
| ③·⑤ 개방 전·대표/운영자 | 현장별 사진/수신·보존 합의, 객체·PDF·Drive·백업 복구와 만료 처리 | 장기 보존 예외 사유와 만료일, 실제 파기/실패 결과가 남고 복원 시 만료 자료가 재노출되지 않는다. |

이 문서는 설계 인수 범위를 정한다. 위 시험 및 운영 SQL 반영·실제 발송·배포 결과는 각 묶음 인수 때 기록한다.
