# ERP 2B 조사 — 방문 사진·폰 사진 처리·보고서 PDF·달력·반복 일정·공휴일·설문·고객 요청·알림·지도

작성 2026-12-05. 설계가 아니라 조사다. 저장소 코드는 수정하지 않았다. `.env`와 비밀 파일은 읽지 않았고 DB에 접속하지 않았다. 사진·PDF·번들 실험은 저장소 밖 임시 폴더에서 했다(저장소의 `pdfkit`·글꼴은 읽기만 했다). 공식 문서나 실험으로 확인하지 못한 항목은 **확인 필요**다.

기준은 [ROADMAP.md](ROADMAP.md) 1·2·3·5장(2B 행), [PLAN-v2.md](PLAN-v2.md) 4-2장, [PHASE2A-DESIGN.md](PHASE2A-DESIGN.md)·[PHASE2A-RESEARCH.md](PHASE2A-RESEARCH.md)다. 2A에서 정한 것(pdfkit 0.21.0 + Pretendard 한글 PDF, 공개 토큰 페이지 보안, 구글 드라이브 `drive.file`, 카페24 SMTP, Vercel 크론 + 잠금 행)은 다시 따지지 않고 그대로 쓴다. 코드는 [server/site-image-routes.ts](../../server/site-image-routes.ts), [server/routes.ts](../../server/routes.ts), [server/erp/intake-guard.ts](../../server/erp/intake-guard.ts), [server/slack/subscription-notices.ts](../../server/slack/subscription-notices.ts), [shared/erp-schema.ts](../../shared/erp-schema.ts), [vercel.json](../../vercel.json)을 봤다. 같은 시각 아스트라가 [PHASE2B-DESIGN.md](PHASE2B-DESIGN.md)를 쓰고 있다. 이 문서는 그 파일을 고치지 않는다. 초안과 다르거나 초안에 빠진 점은 10장에 모았다.

## 0. 결론 — 추천안

| 항목 | 추천 | 버전 고정 | 이유 |
|---|---|---|---|
| 1. 방문 사진 저장 | **Vercel Blob 비공개 저장소를 새로 만든다.** 폰에서 줄인 JPEG를 ERP 함수로 보내고, 서버가 검사·메타데이터 제거 뒤 `put(…, { access: "private" })`로 저장한다. 보기는 ERP 함수가 권한을 검사하고 `get()`으로 흘려 준다. 새 저장소는 **환경 변수 접두사를 붙여 연결**하고 ERP 코드에서 `storeId`를 명시한다. | `@vercel/blob` 2.8.2(설치된 판, `^` 빼고 고정). 새 패키지 없음 | 기존 저장소는 공개이고 접근 방식은 저장소를 만들 때 정해져 바꿀 수 없다. 폰에서 줄이면 한 장이 0.1~0.6MB라 함수 본문 한도 4.5MB에 걸리지 않는다. 그래서 클라이언트 업로드 토큰이 필요 없다. 비용은 Pro 기준 월 1달러 안팎이다(1.5). **Hobby 요금제면 쓰면 안 된다**(첫 달에 한도 초과로 30일 정지). |
| 2. 폰 사진 전처리 | 의존성 없이 `createImageBitmap` + `<canvas>` + `toBlob("image/jpeg")`. 한 번 해독해서 **보관용 긴 변 1600px·품질 0.8**과 **보고서용 긴 변 1024px·품질 0.7** 두 벌을 만든다. WebP는 쓰지 않는다. 버튼은 ‘사진 찍기’(`capture="environment"`)와 ‘앨범에서 고르기’ 둘. 약한 전파에는 사진별 대기열 + 같은 업로드 키 재전송으로 충분하다. | 없음 (대안 `browser-image-compression` 2.0.2) | 크롬 실험에서 다시 그린 JPEG에는 EXIF·GPS·기기 정보가 하나도 남지 않았고, EXIF 회전도 자동 적용됐다(2.1). pdfkit은 WebP를 넣지 못한다. 대안 패키지는 2023-03 이후 새 판이 없다. |
| 3. 사진 넣은 보고서 PDF | 기존 pdfkit에 **보고서용 1024px JPEG**를 그대로 넣는다. pdfkit은 JPEG를 다시 압축하지 않고 바이트 그대로 싣는다. 서버 이미지 축소는 하지 않는다. | `pdfkit` 0.21.0(기존). `sharp` 0.35.6은 쓰지 않음 | 실험에서 20장 + 체크리스트 1.36MiB, 0.15초였다. 무거운 사진 기준으로도 20장 약 2.7MiB다. 4MiB 안에 들어간다(3.2). |
| 4. 달력 | 의존성 없이 CSS grid로 PC 월·주 보기, 폰은 날짜별 목록. 날짜 옮기기는 **‘날짜 바꾸기’**(기존 ERP처럼 `<input type="date">`)가 기본이고 끌기는 쓰지 않는다. | 없음 (대안 `@fullcalendar/react` 7.1.5 + `temporal-polyfill` 1.0.9) | 방문은 하루 몇 건이라 시간 격자가 필요 없다. 후보 라이브러리는 gzip 49~86KB다(4.2). 날짜 이동에는 어차피 연기 사유 입력이 붙어 끌기의 이점이 작다. |
| 5. 반복 일정·공휴일 | 반복은 **최소 구조 세 가지**(매주 요일 / 격주 요일 + 기준 주 / 매월 n째 요일 목록)를 `date-fns`로 직접 계산한다. 공휴일은 **DB 표 + 주 1회 천문연 특일 정보 API 동기화 + 회사 휴무 수동 추가**. 공휴일에 걸린 방문은 자동으로 옮기지 않고 ‘휴무 확인’ 표시와 **앞 영업일 제안**을 붙인다. | 없음 (`date-fns` 3.6.0 설치됨. 대안 `rrule` 2.8.1, API 키가 없으면 `@hyunbinseo/holidays-kr` 5.2027.2) | 세 규칙이면 ‘주 1회·월 2회·월 1회·격주’를 다 표현한다. `rrule`은 2023-11 이후 새 판이 없다. 2026년에만 노동절·제헌절이 공휴일로 새로 들어왔다. 정적 표는 이렇게 낡는다(5.4). |
| 6. 만족도 설문 | 승인된 보고서 메일에 링크 하나. **1~5점(필수) + 한 줄(선택)**. 같은 계약은 **월 1회** 상한. 2A 서명 페이지 패턴(프래그먼트 토큰, GET 무기록, POST로만 기록)을 그대로 쓴다. 메일 안에 별 다섯 개 링크를 넣어 누르는 즉시 기록하는 방식은 쓰지 않는다. 이름·연락처는 받지 않는다. | 없음 | Jobber도 작업 종료 뒤 메일 한 통에 점수 하나를 묻는다. 메일 보안 스캐너가 링크를 먼저 누르므로 GET 기록은 가짜 응답을 만든다. |
| 7. 고객 요청 접수 | 기본은 **직원 접수**(전화·메일·카카오톡 채널·홈페이지 문의를 직원이 등록). 현장 QR 공개 폼은 **기본 꺼짐**. 켤 때는 현장별 회전 토큰, 기존 홈페이지 접수 가드(허니팟 + DB 속도 제한) 재사용, 사진 최대 3장, ‘확인 대기’ 접수만 허용한다. | 없음 | QR은 사진 한 장으로 퍼지고 가짜 QR을 덧붙이는 피싱도 막기 어렵다. 고객사는 몇 곳이고 연락 창구가 이미 있다. |
| 8. 알림 | 전날 저녁 내일 방문 슬랙 DM은 기존 봇 경로(`conversations.open` → `chat.postMessage`)를 재사용한다. 고객 문자·알림톡은 보류. 판단 자료만 8장에 둔다. | 없음 | 봇 권한(`chat:write`, `im:write`)과 직원-슬랙 사용자 연결(`erp_staff.slack_user_id`)이 이미 있다. |
| 9. 위치·동선 | 기본 **카카오맵 웹 링크** `https://map.kakao.com/link/search/{주소}` 하나. 폰에서만 ‘네이버 지도 앱’ 버튼 `nmap://search?query={주소}&appname=simda.kr`(안드로이드는 `intent://` 형식). 길찾기는 좌표가 있어야 해서 2B에서는 하지 않는다. | 없음 | 둘 다 키가 필요 없다. 카카오 링크는 PC·모바일 웹으로 자동 연결된다. 현장 표에는 주소만 있고 좌표가 없다. |

설계에 바로 넣을 것:

1. **새 비공개 Blob 저장소를 기본 이름으로 연결하면 기존 공개 업로드가 그 저장소로 간다.** SDK는 `token` 옵션 → OIDC 토큰 + `BLOB_STORE_ID` → `BLOB_READ_WRITE_TOKEN` 순서로 자격을 고른다(1.3). 새 저장소는 접두사를 붙여 연결하고 ERP 코드에서만 `storeId`를 넘긴다.
2. 사진 형식은 **JPEG만** 받는다. pdfkit은 JPEG·PNG만 넣을 수 있다(3.1).
3. **보고서용 작은 JPEG는 폰에서 같이 만든다.** 서버에는 이미지 축소 도구가 없고, 넣으려면 `sharp` 같은 네이티브 모듈이 필요하다(3.3).
4. 서버의 ‘정제’는 다시 인코딩이 아니라 **JPEG 구간 검사와 메타데이터 구간 삭제**로 한다. 의존성 없이 된다(1.4).
5. 공휴일 자료는 연 1회 손으로 넣는 표로 두지 않는다. 2026년 공휴일이 법 개정으로 두 개 늘었다(5.4).
6. 설문 메일에 ‘누르면 바로 점수가 기록되는’ 링크를 넣지 않는다(6.3).

## 1. 방문 사진 저장

### 1.1 후보 비교

| 항목 | Vercel Blob 비공개 | Supabase Storage 비공개 버킷 | 구글 드라이브(2A ⑤) |
|---|---|---|---|
| 비공개 방식 | 저장소 단위로 공개/비공개를 정한다. **만든 뒤 바꿀 수 없다.** 읽기는 자격 증명이 있는 서버 `get()`이나 사전 서명 URL만 된다. | 버킷 단위. `storage.objects`의 RLS 정책으로 접근을 정한다. 서비스 키는 RLS를 건너뛴다. | 파일은 연결한 구글 계정 소유. `drive.file` 범위라 앱이 만든 파일만 다룬다. |
| 폰에서 직접 업로드 | `upload()` + `handleUpload()`(정적 읽기·쓰기 토큰 필요, OIDC 불가) 또는 `uploadPresigned()` + `handleUploadPresigned()`(OIDC 가능). 둘 다 설치된 2.8.2에 있다. | `createSignedUploadUrl`(2시간 유효) + `uploadToSignedUrl`. 큰 파일은 TUS 재개 업로드(6MB 조각, URL 24시간). | 서버가 계정 토큰으로 올린다. 브라우저 직접 업로드는 계정 토큰을 넘겨야 해서 맞지 않는다. |
| 보기 | 함수에서 `get()` 스트림을 돌려주거나, 사전 서명 GET URL(기본 1시간, 최대 7일). | `createSignedUrl(path, expiresIn초)`. 상한은 문서에 없다. | 파일이 비공개라 서버가 계정 토큰으로 받아 흘려 줘야 한다. |
| 비용(월 3,000장 가정, 1.5) | Pro: 월 1달러 안팎. **Hobby: 업로드 6,000회가 고급 작업 한도 2,000회를 넘어 30일 정지.** | Pro: 저장 100GB 포함이라 몇 년간 추가 0원. Free: 1GB라 첫 달에 찬다. | 무료(계정 용량 안) |
| 삭제·보관 | `del()` 무료. `ttlDays` 1~730일 자동 삭제(쓰기마다 고급 작업 추가). | `remove()`. 자동 만료는 찾지 못했다. | 계정 주인이 지울 수 있다. ERP가 보관을 보장하지 못한다. |
| 이 저장소의 준비 | SDK 설치됨. 홈페이지 이미지용 클라이언트 업로드 코드가 이미 있다. **기존 저장소는 공개라 재사용 불가**, 새 저장소가 필요하다. | DB만 `pg`로 쓴다. `@supabase/supabase-js`가 없고, Storage용 URL·서비스 키 환경 변수가 있는지 **확인 필요**. | 선택 기능이라 꺼져 있을 수 있다. 6개월 미사용·권한 회수로 끊긴다(2A 조사 4.3). |
| 판단 | **채택**(Pro일 때) | Vercel이 Hobby로 남으면 이쪽 | 사진 원본 저장소로는 쓰지 않는다. 발송한 보고서 PDF 사본만(2A ⑤ 그대로) |

기존 저장소가 공개라는 근거: [SiteImagesTab.tsx](../../client/src/components/admin/SiteImagesTab.tsx) 54줄과 [server/routes.ts](../../server/routes.ts) 557줄이 모두 `access: "public"`으로 올린다. 대시보드에서 저장소 종류를 보는 것은 **확인 필요**지만, 공개로 올리는 코드가 운영 중이므로 공개 저장소로 본다. Vercel 문서는 “Files are private or public depending on the store you create”, “you cannot change it after the creation of a blob store”라고 적고, 공개·비공개 내용을 다른 저장소로 나누라고 권한다.

### 1.2 업로드 방식 — 클라이언트 토큰보다 서버 경유

과제 문구는 “폰에서 직접 업로드(함수 4.5MB 한도 우회 — 클라이언트 업로드 토큰)”를 물었다. 원본을 그대로 올린다면 맞는 말이다. 그런데 2장대로 폰에서 먼저 줄이면 한 장이 보관용 0.1~0.6MB, 보고서용 0.02~0.15MB다(2.1 실험). 두 벌을 한 요청에 담아도 1MB 안팎이라 4.5MB 한도에 닿지 않는다. 그러면 서버 경유가 더 단순하고 안전하다.

| | 서버 경유 `put()` (추천) | 클라이언트 토큰 `upload()` |
|---|---|---|
| 서버가 저장 전에 바이트를 보나 | 본다. 형식·크기·픽셀 수 검사, 메타데이터 구간 삭제, SHA-256 | 못 본다. 저장된 뒤 `head()`·`get()`으로 다시 확인하고 아니면 지워야 한다 |
| 필요한 끝점 | 사진 저장 하나 | 토큰 발급 + 저장 확인(또는 완료 웹훅) |
| 완료 알림 | 필요 없다 | `onUploadCompleted` 웹훅은 로컬에서 동작하지 않고, 400 응답에는 재시도하지 않는다. 이것만 믿으면 기록이 빠진다 |
| 자격 증명 | OIDC 그대로 | `handleUpload`는 정적 읽기·쓰기 토큰이 필요하다(OIDC 불가) |
| 함수 부담 | 장당 1MB 안팎을 한 번 통과. 비용은 무시할 만하다 | 없다 |
| 원본이 4.5MB를 넘을 때 | 받지 않는다. 폰에서 해독을 못 한 사진(안드로이드 크롬의 HEIC 등)은 ‘JPEG로 다시 선택’ 안내 | 받을 수 있다. 하지만 서버가 줄이지 못하니 보고서에 넣을 수 없다 |

요청 본문은 이미 설치된 `multer` 2.0.2(`memoryStorage`, 크기 제한)로 받는다. 기존 문서 업로드가 같은 방식이다([server/routes.ts](../../server/routes.ts) 522줄).

### 1.3 저장소 연결의 함정 (SDK 코드로 확인)

설치된 `@vercel/blob` 2.8.2의 자격 선택 순서는 이렇다(`dist/chunk-*.js`의 자격 함수).

1. 호출에 넘긴 `token`
2. OIDC 토큰(`oidcToken` 옵션 또는 `VERCEL_OIDC_TOKEN`) + 저장소 ID(`storeId` 옵션 또는 **`BLOB_STORE_ID` 환경 변수**)
3. `BLOB_READ_WRITE_TOKEN` 환경 변수

Vercel은 새 Blob 연결에 기본으로 OIDC(`BLOB_STORE_ID`)를 쓴다. 새 비공개 저장소를 접두사 없이 연결하면 `BLOB_STORE_ID`가 생기고, `token`을 넘기지 않는 기존 공개 업로드(`server/routes.ts`의 문서 `put`)가 **비공개 저장소로 가게 된다.** 홈페이지 이미지의 `handleUpload`는 읽기·쓰기 토큰만 보므로 영향이 없지만, 문서 업로드는 깨진다.

그래서 이렇게 한다.

- 새 저장소를 프로젝트에 연결할 때 **사용자 지정 환경 변수 접두사**(예: `ERP_PHOTOS`)를 준다. 기존 `BLOB_READ_WRITE_TOKEN`은 그대로 둔다.
- ERP 사진 코드는 모든 호출에 `storeId: process.env.<접두사 붙은 저장소 ID>`를 넘긴다. OIDC 토큰은 SDK가 알아서 읽고 갱신한다.
- 접두사를 붙였을 때 생기는 변수 이름의 정확한 형식은 문서에 없다. 연결한 뒤 Vercel 환경 변수 목록에서 이름만 본다. **확인 필요**.
- 로컬 개발은 `vercel env pull`로 받은 OIDC 토큰이 만료되면 다시 받아야 한다. 귀찮으면 로컬 `.env`에만 새 저장소의 읽기·쓰기 토큰을 두고 `token`으로 넘긴다.

### 1.4 서버에서 하는 일 (네이티브 모듈 없이)

1. 권한: 활성 직원, 그 방문의 배정 직원 또는 대표. 방문·대상·요청 중 어디에 붙는 사진인지.
2. 크기: 보관용 1MiB, 보고서용 400KiB 정도를 상한으로 둔다(실험 최대값의 약 두 배).
3. JPEG 구조 검사: `FFD8`로 시작하고 `FFD9`로 끝나는지, SOF 구간의 가로·세로가 긴 변 기준(1600 / 1024) 이하인지. pdfkit의 `JPEG` 클래스가 하는 정도의 바이트 읽기라 수십 줄이다.
4. 메타데이터 구간 삭제: `APP1`(EXIF·XMP), `APP13`(IPTC), `COM` 구간을 잘라 낸다. 색 정보 `APP2 ICC_PROFILE`과 `APP0 JFIF`는 남긴다. 다시 인코딩하지 않으니 화질이 그대로다. 크롬 출력에는 애초에 이 구간이 없었다(2.1). 폰 브라우저가 다르게 굴 때를 대비한 이중 안전장치다.
5. SHA-256을 재고, 사진 UUID로 정한 경로에 `put(path, bytes, { access: "private", contentType: "image/jpeg", allowOverwrite: false, storeId })`.
6. DB 행은 사진 UUID 고유 키로 `ON CONFLICT DO NOTHING`. 같은 UUID 재전송은 이미 저장된 결과를 돌려준다. 저장소에는 있는데 DB 행이 없으면(중간 실패) 하루 한 번 `list({ prefix })`로 대조해 24시간 넘은 고아 파일을 `del()`한다. `del()`은 무료다.

서버의 `put()` 자체는 SDK가 네트워크 오류·5xx를 최대 10번 다시 시도한다(`VERCEL_BLOB_RETRIES` 기본 `"10"`, SDK 코드 확인). 폰 → ERP 구간의 재시도는 앱이 맡는다(2.5).

### 1.5 비용 추정

가정: 방문 월 300건 × 10장 = **월 3,000장**. 장당 보관용 약 250KB + 보고서용 약 100KB = 0.35MB(2.1 실험의 카메라 원본·잎 많은 사진 기준). 저장량은 월 약 1.05GB씩 는다.

| | Vercel Blob Pro | Vercel Blob Hobby | Supabase Pro | Supabase Free |
|---|---|---|---|---|
| 포함량 | 사용량 과금(월 크레딧에서 차감) | 저장 1GB, 간단 작업 1만, 고급 작업 2천, 전송 10GB | 저장 100GB, 비캐시 전송 250GB | 저장 1GB, 전송 5GB |
| 1년 뒤 저장 12.6GB | $0.29/월 ($0.023/GB-월) | 초과 | 포함 | 초과 |
| 3년 뒤 저장 37.8GB | $0.87/월 | 초과 | 포함 | 초과 |
| 업로드 6,000회/월 | 고급 작업 $0.03 ($5/백만) | **2천 초과 → 30일 정지** | 포함 | — |
| 보기 전송 월 5GB(가정) | Blob 전송 $0.25 + Fast Origin Transfer $0.30 | 10GB 안 | 포함 | 5GB 경계 |

- Vercel 단가는 문서의 iad1 예시다. 서울 단가와 저장소를 서울(icn1)에 둘 수 있는지는 **확인 필요**(문서: 19개 지역 중 고를 수 있고, 만든 뒤 바꿀 수 없다).
- Hobby는 한도를 넘으면 “you will not be able to access Vercel Blob … wait until 30 days”다. 홈페이지 이미지도 같은 계정 한도를 쓰므로 함께 멈춘다. Hobby는 비상업 용도 조건도 있다. 프로젝트 요금제는 2A 조사에서도 확인 필요였다(2A 조사 10장 15번).
- 정리: **Pro면 Vercel Blob, Hobby를 유지하면 Supabase Storage(Supabase가 Pro일 때)**. 둘 다 아니면 사진 기능을 열지 않는다(설계 초안의 ‘저장소가 준비되지 않으면 업로드를 끈다’와 같다).

### 1.6 보기와 서명 URL 수명

- **기본: ERP 함수가 흘려 준다.** `GET /api/erp/photos/:id`가 매번 직원·배정·현장을 검사하고 `get(path, { access: "private", ifNoneMatch, storeId })`의 스트림을 돌려준다. `ETag`와 `Cache-Control: private, no-cache`로 브라우저가 304를 받게 한다. Vercel 비공개 저장소 문서의 예시와 같은 방식이다. 같은 출처 쿠키라 `<img src>`가 그대로 되고, 권한을 거두면 바로 막힌다. 설계 초안의 “사진 읽기는 매번 ERP가 검사”와 맞는다.
- **사전 서명 URL은 필요해질 때만.** `issueSignedToken`(기본 1시간, 최대 7일) → `presignUrl({ operation: "get", pathname, validUntil })`. 목록 썸네일이 느려지면 5~15분짜리로 쓴다. 발급 뒤에는 회수할 수 없으므로 수명을 짧게 둔다. 문서 예시는 `fetch()`뿐이라 `<img src>`로 되는지는 **확인 필요**.
- **고객에게는 사진 링크를 보내지 않는다.** 보고서 PDF를 첨부한다. 링크를 보내면 수명을 7일 넘게 줄 수 없고, 메일이 전달되면 그대로 열린다.

### 1.7 삭제·보관

- 보관 기한은 DB에 두고 매일 크론이 `del()`한다. `ttlDays`는 쓰지 않는다. 쓰기마다 고급 작업이 하나 더 들고(60일 단위), 기한을 나중에 바꾸기 어렵다.
- 제안: 발송한 보고서 PDF와 그 판에 들어간 사진은 **5년**(청구 근거 서류로 보고 국세기본법 증빙 기간에 맞춤), 보고서에 넣지 않은 사진은 **계약 종료 후 1년**. 기간 확정은 대표 결정이다. **확인 필요**.
- 사진에는 고객사 직원 얼굴·명찰·모니터 화면이 찍힐 수 있다. 개인정보다. 촬영 안내(사람·서류·화면을 피함)와 고객 요청 시 삭제 경로를 둔다. 병원·법무법인 같은 고객사가 촬영이나 외부 제공을 막는지 계약 때 확인한다. **확인 필요**.

## 2. 폰 사진 전처리

### 2.1 실험: 크롬에서 줄이기·메타데이터·회전

헤드리스 크롬 158(이 맥)에서 `fetch → createImageBitmap → canvas.drawImage → toBlob`을 돌렸다. 사진은 저장소의 이미지 6장과, 카메라 원본(5184×3456, 5.3MB)에 `exiftool`로 **EXIF 회전 6(90° 시계방향)·GPS(서울시청)·기기명(iPhone 15)**을 넣은 시험 파일 1장이다.

| 변형 | 카메라 원본 | 잎 많은 사진(1400×1896) | 7장 범위 | 인코딩 시간 |
|---|---|---|---|---|
| 긴 변 2048, JPEG 0.85 | 396KB | 620KB | 125~620KB | 49~233ms |
| **긴 변 1600, JPEG 0.8 (보관용)** | **234KB** | **354KB** | 53~354KB | 19~45ms |
| 긴 변 1600, WebP 0.8 | 129KB | 269KB | 21~269KB | 102~187ms |
| 긴 변 1280, JPEG 0.75 | 147KB | 223KB | 26~223KB | 14~26ms |
| **긴 변 1024, JPEG 0.7 (보고서용)** | **97KB** | **133KB** | 15~133KB | 12~22ms |

18메가픽셀 해독은 123~133ms였다. 저장소 이미지 5장은 이미 웹용으로 줄인 파일이라 실제 폰 사진보다 작게 나온다. 실제 크기는 카메라 원본과 잎 많은 사진 칸을 기준으로 본다.

- **메타데이터:** 모든 출력에 `APP1 Exif` 구간이 없었다. `exiftool`로 시험 파일의 출력을 보니 `JFIFVersion 1.01` 하나만 남았다. 회전·GPS·기기명이 모두 사라졌다. 캔버스는 픽셀만 가지므로 다시 인코딩하면 원본 메타데이터가 따라오지 않는다.
- **회전:** 시험 파일(저장은 가로 5184×3456, EXIF 6)의 `createImageBitmap` 결과가 3456×5184 세로였다. `imageOrientation: "none"`을 줘도 같았다. 크롬은 EXIF 회전을 항상 적용한다. 출력 JPEG를 PDF에 넣어 그림으로 떠 보니 바르게 서 있었다. 직접 회전 코드를 쓸 필요가 없다.
- **WebP:** JPEG보다 30~60% 작지만 인코딩이 3~5배 느리고, pdfkit이 WebP를 넣지 못한다(3.1). 쓰지 않는다.
- **iOS 사파리는 이 실험에 없다.** 같은 동작(메타데이터 없음, 회전 적용)을 iPhone 실기기에서 한 번 확인한다. **확인 필요**.

### 2.2 HEIC

- **iOS:** WebKit은 예전에 iOS 파일 입력의 HEIC를 항상 JPEG로 바꿨다. 2024-03 WebKit 변경(“Avoid transcoding images on file inputs unless the set of image types is explicitly restricted”) 뒤로는 `accept`가 특정 형식으로 좁혀졌을 때만 바꾼다. 그래서 `accept="image/*"`면 최신 iOS는 HEIC를 그대로 넘길 수 있다. 다행히 Safari 17부터 HEIC를 해독한다. 어느 쪽으로 오든 캔버스를 거치면 JPEG가 된다.
- `accept`에 `image/heic`를 넣지 않는다. 넣으면 Safari 17+가 JPEG·PNG를 HEIC로 바꿔 보냈다는 보고가 있다. 반대로 `accept="image/jpeg,image/png"`처럼 좁히면 iOS가 목록의 첫 형식(JPEG)으로 바꿔 준다는 보고가 있다. 이 방식이 안드로이드에서 카메라 메뉴를 숨기는지는 모른다. 기본은 `image/*`로 두고, 실기기 시험에서 HEIC 문제가 보이면 좁힌 목록을 시험한다. **확인 필요**.
- **안드로이드 크롬:** 기본 카메라는 JPEG다. 삼성 ‘고효율 사진’ 같은 HEIF 설정을 켠 사진을 고르면 크롬이 해독하지 못할 수 있다. `createImageBitmap`이 실패하면 “이 사진은 열 수 없습니다. 카메라로 다시 찍거나 JPEG 사진을 고르세요”를 띄우고 그 사진만 뺀다. 원본을 그대로 올리지 않는다. **확인 필요**(실기기).
- 서버는 확장자·`Content-Type`을 믿지 않고 1.4의 JPEG 구조 검사만 믿는다. iOS가 `.heic` 이름에 JPEG 내용을 보내는 경우도 보고됐다.

### 2.3 입력 버튼

- `capture="environment"`를 주면 폰이 바로 후면 카메라를 연다. 대신 앨범에서 고를 수 없다(MDN). 그래서 버튼을 둘로 나눈다. ‘사진 찍기’(`accept="image/*" capture="environment"`, 한 장)와 ‘앨범에서 고르기’(`accept="image/*" multiple`).
- 고른 즉시 원본 크기·픽셀 상한을 본다(설계 초안: 12MiB, 50메가픽셀). iPhone 48MP ProRAW 같은 큰 파일은 해독 전에 거절한다. 24MP·48MP HEIC를 오래된 iPhone이 메모리 부족 없이 해독하는지는 **확인 필요**.
- `createImageBitmap`이 없거나 실패하면 `<img>` + `img.decode()`로 한 번 더 시도한다. `createImageBitmap`은 2021-09부터 주요 브라우저 기본 지원이다(MDN Baseline). `resizeWidth` 같은 해독 단계 축소 옵션은 사파리 지원이 분명하지 않아 쓰지 않는다.

### 2.4 패키지 비교

| 선택 | 판·상태 | 크기(gzip, 실측) | 판단 |
|---|---|---|---|
| 직접(`createImageBitmap` + canvas) | — | 0 | **채택.** 40줄 안팎. 두 벌을 한 번의 해독으로 만든다. |
| `browser-image-compression` | 2.0.2, **2023-03 이후 새 판 없음**, MIT | 20KB | 보류. 하는 일이 같다(캔버스에 다시 그림). 목표 용량에 맞춰 품질을 반복 조정하는 기능이 있지만 여기는 고정 품질이면 된다. |
| `pica` | 10.0.3(2026-08), MIT | 측정 안 함 | 축소 화질(계단 현상)에 불만이 나오면 그때 본다. 크롬 `imageSmoothingQuality: "high"`로 실험 결과는 충분했다. |

### 2.5 약한 전파(지하 현장)에서 재시도

오프라인 PWA는 범위 밖이다. 간단한 대기열로 충분하다.

1. 사진마다 폰에서 UUID를 만들고 상태(대기 / 전송 중 / 저장됨 / 실패)를 표시한다. 이 UUID가 서버의 업로드 키다(1.4의 6번). 같은 사진을 열 번 보내도 한 장이다.
2. 한 번에 한 장씩 보낸다. `fetch`에 `AbortController`로 30초 제한을 두고, 실패하면 2초·4초·8초… 최대 1분 간격으로 다시 보낸다. `navigator.onLine`이 거짓이면 기다리고 `online` 이벤트에 바로 재개한다.
3. 줄인 두 벌을 IndexedDB에 넣어 두면 탭을 닫거나 새로 고쳐도 대기열이 남는다. 원시 IndexedDB로 30줄 안팎이다(대안 `idb-keyval` 6.3.0). 저장됨이 확인되면 지운다. iOS 사파리에서 IndexedDB에 Blob을 넣는 동작은 실기기로 본다. **확인 필요**. 이것까지 하기 싫으면 메모리 대기열 + `beforeunload` 경고로 시작해도 된다. 사진은 폰 앨범에 원본이 남아 다시 고를 수 있다.
4. Background Sync API는 사파리가 지원하지 않아 쓰지 않는다. 페이지가 열려 있을 때만 보낸다.
5. 방문 ‘완료’는 모든 사진이 ‘저장됨’이거나 직원이 사유를 남기고 뺀 뒤에만 된다(설계 초안과 같다).

## 3. 사진 넣은 방문 보고서 PDF

### 3.1 pdfkit의 이미지 처리 (코드 확인)

- `node_modules/pdfkit/js/pdfkit.js`의 `JPEG` 클래스는 JPEG 바이트를 해독하지 않는다. SOF에서 가로·세로·색 공간만 읽고 `Filter: 'DCTDecode'`로 **원래 바이트를 그대로** PDF에 넣는다. 그래서 PDF 크기 ≈ 넣은 JPEG 크기의 합이고, 화질 손실이 없다.
- EXIF 회전을 읽어 그릴 때 돌려 준다(`parseExifOrientation`, `ignoreOrientation` 옵션). 2장 방식이면 회전이 이미 픽셀에 반영돼 있고 EXIF가 없으니 해당하지 않는다.
- 지원 형식은 JPEG와 PNG뿐이다(`PDFImage.open`). WebP·HEIC는 넣지 못한다.
- 같은 이미지를 문자열 경로로 넣으면 한 번만 싣지만, `Buffer`로 넣으면 매번 새로 싣는다. 한 사진을 두 번 쓰지 않으면 상관없다.

### 3.2 실험: 사진 수·크기별 PDF

A4, 첫 쪽 체크리스트 12줄, 다음 쪽부터 2열 사진과 설명(Pretendard). 2.1의 출력 JPEG를 돌려 썼다.

| 넣은 JPEG | 8장 | 20장 | 시간 |
|---|---|---|---|
| 긴 변 2048 / 0.85 | 2.93MiB | **7.00MiB** | 0.15초 |
| 긴 변 1600 / 0.8 | 1.58MiB | 3.68MiB | 0.15초 |
| 긴 변 1280 / 0.75 | 0.96MiB | 2.20MiB | 0.15초 |
| **긴 변 1024 / 0.7** | **0.60MiB** | **1.36MiB** | 0.15초 |

- 시험 세트에 가벼운 사진이 섞였다. 무거운 사진(카메라 원본 97KB, 잎 많은 사진 133KB) 기준으로 1024px 20장이면 약 2.0~2.7MiB에 글꼴·글자 약 0.1MiB가 붙는다. 4MiB(4,194,304바이트) 안이다.
- 1600px 보관용을 그대로 넣으면 20장에서 실제 사진 기준 5~7MiB가 된다. 넘는다. **보고서용 사본이 따로 필요하다.**
- `pdftoppm`으로 둘째 쪽을 그림으로 떠서 봤다. 1024px 사진이 2열 칸(약 85mm)에서 289~385ppi로 찍힌다. 인쇄에도 충분하다. 긴 변 800px로 더 줄여도 된다.

### 3.3 서버 이미지 축소는 하지 않는다

| 선택 | 판 | 판단 |
|---|---|---|
| `sharp` | 0.35.6, libvips 네이티브 바이너리 | 제외. 플랫폼별 바이너리를 빌드 출력(`api.func`)에 맞춰 넣어야 한다. 2A에서 pdfkit 하나로도 빌드 스크립트 세 곳을 고쳤다. |
| `jimp` | 2.3.0, 순수 JS | 제외. 해독·축소·인코딩을 JS로 해서 느리고 무겁다. |
| `@jsquash/jpeg` | 1.6.0(2025-05), WASM | 제외. WASM 파일을 함수에 따로 실어야 한다. |
| Vercel `putImage()` | SDK 함수 | 제외. OIDC가 필요하고 이미지 변환 요금이 붙는다. 폰에서 이미 줄였다. |
| **폰에서 두 벌** | — | **채택.** 한 번 해독해서 인코딩만 두 번. 추가 시간 12~22ms(2.1). |

PDF가 4MiB를 넘으면 사진을 몰래 빼지 않고 직원에게 다시 고르게 한다(설계 초안과 같다). 1024px 사진이라면 30장 가까이 들어가므로, 방문당 사진 상한(초안 8장)이 먼저 걸린다.

## 4. 달력 UI

### 4.1 필요한 것

- PC: 월 보기(날짜 칸에 건수·현장 이름 몇 개), 주 보기(요일 열에 카드). 하루 방문이 몇 건이라 시간 격자(9시~18시 칸)는 필요 없다.
- 폰 360px: 월 격자는 칸이 47px 안팎이라 글자가 들어가지 않는다. 오늘부터 날짜별 목록이 기본이다(설계 초안과 같다).
- 날짜 옮기기: 설계 초안은 이동 때마다 연기 사유·변경자를 남긴다. 끌어서 놓아도 결국 사유 입력 창이 뜬다. 끌기가 줄여 주는 일이 거의 없다.

### 4.2 후보 크기 (이 맥에서 esbuild로 최소화, react·react-dom 제외)

| 후보 | 판·상태 | gzip | 메모 |
|---|---|---|---|
| **직접(CSS grid)** | — | 0 | **채택.** 월 보기 `grid-template-columns: repeat(7, minmax(0, 1fr))`, 주 보기는 요일 7열 목록. 날짜 계산은 설치된 `date-fns` 3.6.0(`startOfWeek({ weekStartsOn: 1 })`, `eachDayOfInterval`). |
| `@fullcalendar/react` | 7.1.5(2026-11), MIT. v7부터 daygrid·list·interaction이 이 패키지의 하위 경로다. `temporal-polyfill` ^1.0.7이 필수 동반 패키지 | 73KB (+ Temporal 폴리필 13KB = 86KB), CSS 32KB | 대안. 표준 플러그인은 MIT, 리소스·타임라인은 유료(Premium). v6 패키지(`@fullcalendar/daygrid` 6.1.22 등)와 섞지 말라고 README가 적는다. |
| `react-big-calendar` | 1.20.0(2026-06), MIT | 73KB(`date-fns` 별도) | 보류. 의존성에 `moment`·`luxon`·`globalize`·`lodash`가 함께 설치된다. |
| `@schedule-x/react` + `@schedule-x/calendar` | 4.1.0 / 4.9.2, MIT. 내부는 preact | 49KB | 보류. `temporal-polyfill` 0.3.2를 정확히 요구해 FullCalendar와 한 폴더에 같이 설치되지 않았다. 끌기는 별도 플러그인이다. |

직접 만들면 월·주 화면과 이동 버튼까지 150~250줄 정도다. 라이브러리를 넣어도 한국어 표기, ERP 색, 360px 목록은 결국 손봐야 한다.

### 4.3 접근성

- 월 격자는 `<table>`에 요일 머리글 `<th scope="col">`를 둔다. 날짜 칸 안의 날짜는 `<button aria-label="12월 5일 금요일, 방문 3건">`이다. 화면 낭독기는 표로 읽고, 키보드는 Tab으로 날짜 버튼을 지난다. 화살표 키 이동은 덤이다.
- 같은 데이터를 **목록 보기**로도 제공한다. 달력이 어려운 사람은 목록으로 같은 일을 한다(설계 초안의 ‘키보드 날짜 이동·목록 보기’와 같다).
- 날짜 옮기기는 ‘날짜 바꾸기’ 버튼 → 기존 ERP와 같은 `<input type="date">`(+ 시간) → 사유 → 저장. WCAG 2.2 2.5.7(끌기 대안)을 처음부터 만족한다. 2A 칸반의 ‘단계 이동’ 선택과 같은 생각이다(2A 조사 6장).
- 터치 버튼 44px, 오늘 표시는 색만이 아니라 글자(‘오늘’)도 붙인다.
- PC 끌기가 꼭 필요해지면 2A 칸반의 HTML 끌어 놓기 코드를 날짜 칸에 쓰고, 놓으면 같은 ‘날짜 바꾸기’ 창을 연다.

## 5. 반복 일정 규칙과 공휴일

### 5.1 최소 구조

지금 현장 선택지는 `주 1회·월 2회·월 1회·비정기`다([shared/erp-options.ts](../../shared/erp-options.ts)). ‘월 2회’는 두 가지로 읽힌다.

| 해석 | 1년 방문 수 | 매달 횟수 |
|---|---|---|
| 첫째·셋째 수요일(매월 n째 요일) | 24 | 항상 2 |
| 격주 수요일(2주 간격) | 26 | 2 또는 3 |

월정액 계약이 ‘월 2회’를 약속했다면 매달 정확히 2회가 나오는 **n째 요일**이 맞다. ‘격주’라고 적힌 계약은 따로 표현해야 한다. 그래서 규칙은 세 가지면 충분하다.

```json
{ "kind": "weekly",   "weekday": 3 }
{ "kind": "biweekly", "weekday": 3, "anchorWeek": "2027-01-04" }
{ "kind": "monthly",  "weekday": 3, "nth": [1, 3] }
```

- `weekday`는 ISO 요일(월 1 ~ 일 7). `anchorWeek`는 격주 기준 주의 월요일. `nth`는 1~4와 -1(마지막). 월 1회는 `nth: [2]` 같은 한 개짜리.
- 여기에 시작일·종료일·시간대·담당을 붙인다. 생성은 `date-fns`로 40~60줄이고, 2027년 1월 실제 날짜를 넣은 단언 테스트 하나를 같이 둔다.
- 같은 규칙의 RFC 5545 표현은 `FREQ=WEEKLY;BYDAY=WE`, `FREQ=WEEKLY;INTERVAL=2;BYDAY=WE`, `FREQ=MONTHLY;BYDAY=+1WE,+3WE`다. 나중에 ICS 내보내기가 필요하면 위 구조에서 이 문자열을 만든다.

### 5.2 `rrule` 패키지를 쓰지 않는 이유

| 패키지 | 판·상태 | gzip(실측) | 판단 |
|---|---|---|---|
| `rrule` | 2.8.1, **2023-11 이후 새 판 없음**, BSD-3 | 13KB | 제외. 실험에서 `+1TU,+3TU`와 격주는 정확했다(2027-01-05, 01-19, 02-02 …). 하지만 세 규칙에 쓰기에는 남는 기능(시간 단위 반복, BYSETPOS 등)이 많고 유지가 멈췄다. 날짜를 UTC `Date`로 다뤄 서울 날짜와 섞으면 하루가 밀리는 실수가 잦다. |
| `rrule-temporal` | 2.3.1(2026-12-04), MIT | 52KB | 제외. 활발하지만 무겁다. |
| 직접(`date-fns`) | 3.6.0 설치됨 | 0 | **채택** |

### 5.3 공휴일에 걸린 방문 — 업계 관행

| 제품 | 동작 | 출처 |
|---|---|---|
| ERPNext Maintenance Schedule | 회사(또는 담당자) 휴일 목록에 걸리면 **하루씩 앞으로 당긴다.** 당긴 날이 계약 시작 전이면 그때만 뒤로 민다. 종료일을 넘으면 종료일로 맞춘다. | `validate_schedule_date_for_holiday_list` 코드 |
| Jobber | 공휴일 자동 처리 기능을 공식 도움말에서 찾지 못했다. 커뮤니티에서는 공휴일 주에 대부분 다시 잡고, 일부 고객은 건너뛴다고 한다. 여러 방문을 한꺼번에 옮기는 도구는 있다. | 도움말·커뮤니티 |
| ServiceTitan | 반복 서비스 이벤트를 최대 12개월 미리 만들고 Follow Up에서 잡거나 넘긴다. 공휴일 제외 설정은 문서에서 찾지 못했다. 사용자 글에 공휴일이 기한을 민다는 불만이 있다. | 도움말·커뮤니티 |

추천: **자동으로 옮기지 않는다.** 공휴일·회사 휴무에 걸린 회차는 원래 날짜를 지키고 ‘휴무 확인’을 표시한다(설계 초안과 같다). 대신 카드에 **“앞 영업일 12/24(목)로 옮기기”** 버튼을 계산해 붙인다(ERPNext 규칙). 앞 영업일이 같은 현장의 직전 방문과 너무 가까우면(예: 3일 이내) 다음 영업일도 같이 보여 준다. 고객사가 공휴일에도 문을 여는 곳이면 현장 설정 ‘공휴일 방문 가능’으로 표시를 끈다.

영업일 = 월~금 − 공휴일 − 회사 휴무. 토요일 방문 현장이 있으면 현장 설정으로 둔다.

### 5.4 공휴일 자료

2026년에만 **노동절(5/1)과 제헌절(7/17)이 공휴일로 새로 들어왔다.** 「공휴일에 관한 법률」 개정안이 2026년 1월·3월 국회를 통과했고, 4월에 공포안·「관공서의 공휴일에 관한 규정」 개정령이 국무회의를 통과했다. 2026-08-15(토)의 대체공휴일 8/17도 있다. 임시공휴일은 보통 몇 주 전에 정해진다. 연 1회 손으로 넣는 표는 이런 변화를 놓친다.

| 방식 | 장점 | 단점 | 판단 |
|---|---|---|---|
| **DB 표 + 천문연 특일 정보 API 주 1회 동기화** | 임시·대체공휴일이 관보 공포 뒤 반영된다(페이지에 ‘업데이트 주기: 실시간’). 무료, 이용 제한 없음 | 공공데이터포털 활용 신청과 서비스 키 필요. XML 기본 | **채택** |
| `@hyunbinseo/holidays-kr` 정적 패키지 | 키가 필요 없다. 5.2027.2에 2026 노동절이 들어 있다. 출처는 우주항공청 월력요항 | 임시공휴일이 생기면 패키지 판 올림 + 재배포가 필요하다 | API 키를 못 받으면 대신 쓴다 |
| 연 1회 손으로 넣는 표 | 가장 단순 | 위 사례처럼 낡는다 | 제외(회사 휴무 입력에만 쓴다) |

- API: `https://apis.data.go.kr/B090041/openapi/service/SpcdeInfoService/getRestDeInfo`, 매개변수 `solYear`·`solMonth`·`ServiceKey`·`numOfRows`. 응답 `locdate`(8자리)·`dateName`·`isHoliday`(Y/N)·`dateKind`. 페이지는 `solMonth`를 공휴일 조회의 필수값으로 적는다. 연 단위 한 번 호출로 되는지, JSON(`_type=json`)을 주는지, 개발계정 일일 한도는 **확인 필요**. 올해·내년을 월별로 받아도 주 24회라 어떤 한도에도 걸리지 않는다.
- 대체공휴일은 ‘관보에 정식 공포된 이후에 적용’이라고 페이지에 적혀 있다. 임시공휴일 포함 여부는 페이지에 없다. 2026년을 실제로 불러 5/1·7/17·8/17이 나오는지 본다. **확인 필요**.
- 표: `erp_holidays(date, name, kind 공휴일/회사휴무, source api/manual, synced_at)`. 동기화는 새 크론 항목을 만들지 않고 기존 `/api/erp/subscriptions/sync`의 한 단계로 주 1회만 돈다(`withErpJobLock` 재사용). 동기화가 새 공휴일을 찾으면 앞으로 42일 안에 그날 잡힌 방문을 ‘휴무 확인’으로 바꾸고 담당자 할 일을 하나 만든다.
- 동기화가 한 번도 성공하지 못한 해는 ‘공휴일 미확인’으로 표시한다(설계 초안과 같다).

## 6. 만족도 설문

### 6.1 업계 관행

- **Jobber:** 작업이 닫히면 후속 메일을 보내고, 선택하면 0~10점 척도를 넣는다. 응답하면 Jobber가 호스팅하는 의견 양식으로 이어진다. 고객별로 끌 수 있고, 보고서에서 점수·의견을 본다. 작업 끝난 뒤 24시간 안에 보내라고 권한다.
- **ServiceTitan:** 작업 완료 설문을 문자·메일로 보낸다.
- **설문 업체 자료(Qualtrics 등):** 서비스 직후, 문제가 해결된 뒤 묻는다. 문항은 1~5개, 가능하면 둘 이하. 건별 설문과 정기 관계 설문을 나누고 발송 빈도 상한을 둔다.
- **응답률:** 믿을 만한 공개 기준치를 찾지 못했다. 업체 마케팅 글의 숫자는 쓰지 않는다. 3개월 운영해 보고 판단한다. **확인 필요**.

### 6.2 심다에 맞춘 형태

- 고객은 B2B 정기관리라 방문이 주 1회까지 잦다. 방문마다 물으면 피로가 쌓인다. **같은 계약 월 1회 상한**(설계 초안과 같다)이 맞다. 단건 시공은 완료 때 한 번.
- **1~5점 하나(필수) + 한 줄 의견(선택, 200자)**이면 충분하다. 0~10점(NPS)은 ‘추천’을 묻는 관계 설문이라 방문 직후 질문으로는 1~5점이 자연스럽다.
- 질문 예: “이번 달 식물 관리에 얼마나 만족하셨나요?” 1~2점이면 대표 후속 할 일을 만든다(설계 초안과 같다).

### 6.3 공개 페이지와 봇

- 2A 서명 페이지와 같은 패턴: 32바이트 토큰을 `/survey#<token>` 프래그먼트로, DB에는 SHA-256만. GET·HEAD는 아무것도 기록하지 않는다. 고객이 ‘설문 열기’를 누를 때의 POST로 교환하고, ‘제출’ POST로 한 번만 기록한다. `no-store`·`no-referrer`·`noindex`·동일 출처 CSP, 채널톡 스크립트 제외(2A 조사 8.3).
- **메일 안에 별 다섯 개 링크를 넣지 않는다.** 흔한 ‘누르면 바로 기록’ 방식은 GET으로 상태를 바꾼다. 메일 보안 스캐너(Microsoft Defender Safe Links 등)가 사람보다 먼저 링크를 연다(2A 조사 8.4). 별 링크를 꼭 넣고 싶다면 `#t=<token>&s=4`처럼 점수를 프래그먼트에 미리 채우기만 하고, 기록은 페이지의 ‘제출’ 버튼으로 한다.
- 카카오톡으로 링크를 전달해도 미리보기 봇은 스크립트를 돌리지 않고 프래그먼트를 받지 못한다. OG 제목은 “심다 만족도 설문” 같은 일반 문구로 둔다(현장명 넣지 않음).

### 6.4 개인정보

- 이름·연락처·소속을 묻지 않는다. 받는 것은 점수, 한 줄 의견, 제출 시각뿐이다.
- 다만 초대는 특정 수신 주소로 갔으므로 **응답은 익명이 아니다.** 화면에 “응답은 심다 담당자가 서비스 개선에 씁니다. 1년 뒤 지웁니다” 같은 한 줄로 목적·보관 기간을 알린다. 보관 기간은 대표 결정이다.
- IP는 속도 제한 키로만 쓰고(해시, 짧은 창) 응답 행에 넣지 않는다. 의견 칸 아래에 “이름·전화번호는 적지 마세요”를 둔다.

## 7. 고객 요청 접수

### 7.1 현장 QR 공개 폼의 위험과 이점

| 위험 | 내용 | 줄이는 방법 |
|---|---|---|
| 토큰 유출 | QR 스티커는 사진 한 장으로 퍼진다. 퇴사자·방문객도 가진다 | 현장별 무작위 토큰을 프래그먼트(`/r#<token>`)에 넣고, 유출되면 그 현장만 새 토큰으로 바꾸고 스티커를 다시 붙인다 |
| 스팸·남용 | 장난 접수, 반복 제출 | 기존 홈페이지 접수 가드 재사용(`companyWebsite` 허니팟 + DB 공유 IP 속도 제한, [server/erp/intake-guard.ts](../../server/erp/intake-guard.ts)). 토큰별 하루 상한(예: 5건). 접수는 ‘확인 대기’로만 들어오고 방문을 자동으로 만들지 않는다 |
| 첨부 사진 | 엉뚱한 사진, 저장 비용 | 최대 3장, 2장의 폰 축소 그대로, 비공개 저장소의 격리 경로. 직원이 확인한 뒤 요청에 붙인다 |
| 정보 노출 | 링크만으로 방문 일정·담당·주소를 보면 안 된다 | 폼에는 현장 표시명 정도만(또는 아무것도) 보인다. ERP 조회 API는 열지 않는다 |
| 가짜 QR(큐싱) | 누가 피싱 QR을 위에 덧붙이면 막을 수 없다 | 스티커에 `simda.kr` 주소를 글자로 같이 인쇄한다. 폼에서 비밀번호·결제 정보를 절대 묻지 않는다 |

이점: 계약 담당자가 아닌 사무실 직원도 바로 알릴 수 있고, 현장이 자동으로 정해지고, 사진이 진단에 도움이 된다.

### 7.2 대안

| 경로 | 비용 | 현장 식별 | 판단 |
|---|---|---|---|
| 전화·메일·카카오톡 채널 1:1 채팅 → 직원 접수 | 0 | 직원이 확인 | **기본.** 고객이 이미 쓰는 창구 |
| 홈페이지 문의 폼(`/support`) → 직원 접수 | 0 | 직원이 확인 | 기본. 원 문의 ID를 요청에 남겨 중복을 막는다(설계 초안과 같다) |
| 현장 QR → ERP 공개 폼 | 개발·운영 부담 | 자동 | 기본 꺼짐. 고객사가 늘거나 요청이 많은 현장이 생기면 켠다 |

- 화분이나 관리 안내 카드에 붙일 스티커에는 우선 **카카오톡 채널 QR과 전화번호**를 넣는다. 카카오톡 채널은 채널 관리자센터에서 채널 QR을 받을 수 있다.
- 카카오톡 채널 채팅을 ERP로 자동으로 가져오는 공식 경로는 이번 조사에서 확인하지 못했다. 직원이 옮겨 적는다. **확인 필요**.

### 7.3 추천 기본값

2B는 **직원 접수만** 연다(설계 초안과 같다). QR 폼은 설정에 ‘현장별 공개 접수’ 스위치로 두되 기본 꺼짐. 켤 때 7.1의 표를 전부 만족해야 한다.

## 8. 알림

### 8.1 전날 저녁 슬랙 DM

- 기존 경로: [server/slack/subscription-notices.ts](../../server/slack/subscription-notices.ts)가 `web.conversations.open({ users })` → `web.chat.postMessage`로 직원에게 DM을 보낸다. 결재 알림([server/slack/approvals.ts](../../server/slack/approvals.ts))도 같다. 앱 권한은 `chat:write`, `im:write`, `users:read`가 이미 있다([slack-app-manifest.yml](slack-app-manifest.yml)). 직원-슬랙 연결은 `erp_staff.slack_user_id`(고유 색인)다.
- 그래서 새 권한·새 Vercel 크론 없이 99 서버 봇의 주기 작업에 단계 하나를 더하면 된다(설계 초안과 같다). DM에는 건수와 ERP 링크만, 주소·출입 메모는 넣지 않는다.

### 8.2 고객 방문 안내 문자·알림톡 (보류, 판단 자료)

| 항목 | 내용 |
|---|---|
| 알림톡 | 카카오톡 채널을 추가하지 않은 사람에게도 보낼 수 있는 **정보성** 메시지. 승인된 템플릿만 보낼 수 있고 광고가 섞이면 보낼 수 없다. 방문 안내는 정보성에 해당한다. |
| 알림톡 준비 | 카카오톡 채널 개설 → **비즈니스 채널** 전환, 홈 공개 켬, 고객센터 연락처 입력. 카카오와 계약한 **공식 딜러사**를 통해서만 쓴다. 템플릿 검수는 영업일 2일 안에 차례로 처리된다. 버튼 이름에 변수를 넣거나 변수가 40개를 넘으면 반려된다. |
| 단가(예: 솔라피, VAT 별도) | 알림톡 13원, SMS(90바이트) 18원, LMS(2,000바이트) 45원, MMS 110원. 물량 할인이 있다. 딜러마다 다르다. |
| 월 비용 예 | 방문 월 300건에 전날 안내 한 통씩 알림톡이면 약 3,900원 + VAT. |
| 문자 발신번호 | **발신번호 사전등록제**(전기통신사업법 제84조의2, 2015-10-16 시행). 쓸 번호를 미리 등록하고 본인 인증을 거친다. 대표 명의 번호는 문자 본인인증 또는 통신서비스 이용증명원, 직원 번호는 재직증명서가 더 필요하다. 서류는 6개월 안 발급분. 2026-09-09부터 새로 등록한 번호는 24개월 유효. |
| 친구톡 | 솔라피 안내 기준 2025-12-31 종료. 광고성 메시지는 다른 상품을 봐야 한다. |

판단: 고객사 수가 적고 담당자 연락이 이미 된다. 방문 안내 자동 발송은 ‘연락 누락’이 실제 문제가 될 때 연다. 열 때는 알림톡을 먼저 시도하고 실패하면 문자로 대체 발송하는 딜러 기능을 쓴다.

## 9. 위치·동선

### 9.1 키 없이 여는 링크

| 지도 | 형식 | 확인 |
|---|---|---|
| 카카오맵 웹 검색 | `https://map.kakao.com/link/search/{검색어}` | 공식 가이드. “사용자의 환경에 따라 PC 버전의 Kakao 지도 또는 모바일웹 Kakao 지도로 자동 연결”. 키 없음 |
| 카카오맵 웹 길찾기 | `https://map.kakao.com/link/to/{이름},{위도},{경도}`, `/link/by/{car·traffic·walk·bicycle}/…` | 공식 가이드. **좌표가 필요하다** |
| 카카오맵 앱 | `kakaomap://…` | 공식 가이드에 없다. 확인하지 못했다 |
| 네이버 지도 앱 검색 | `nmap://search?query={인코딩한 검색어}&appname={앱·웹 식별 문자열}` | 공식 가이드(네이버 클라우드). `appname` 필수 |
| 네이버 지도 앱 길찾기 | `nmap://route/car?dlat=…&dlng=…&dname=…&appname=…` | `dlat`·`dlng` 필수. 출발지를 빼면 현재 위치. **좌표가 필요하다** |
| 네이버 지도 웹 | 공식 가이드에 https 형식이 없다 | 설계 초안의 `https://map.naver.com/p/search/{주소}`는 **확인 필요** |

### 9.2 폰에서 앱·웹 나누기

- 기본 버튼 하나는 카카오맵 웹 링크다. 모든 기기에서 열리고, 카카오가 PC·모바일 웹을 알아서 고른다. 카카오 모바일 웹에서 앱으로 넘어가는지는 **확인 필요**.
- 폰에서만 ‘네이버 지도’ 버튼을 하나 더 둔다.
  - 안드로이드: `intent://search?query=…&appname=simda.kr#Intent;scheme=nmap;action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE;package=com.nhn.android.nmap;end`. 앱이 없으면 구글 플레이로 간다(가이드).
  - iOS: `nmap://search?…`로 이동하고, 앱이 없으면 아무 일도 일어나지 않는다. 가이드는 타이머로 앱스토어로 보내는 예를 들지만, 사용자를 앱스토어로 보내는 것보다 버튼 아래 “네이버 지도 앱이 있어야 열립니다” 안내가 낫다.
  - 기기 판별은 `navigator.userAgent`의 Android/iPhone 정도면 된다. 틀려도 카카오 버튼이 남는다.
- `appname`에는 서비스 도메인 `simda.kr`를 넣는다(가이드: 앱 또는 웹 페이지를 식별하는 문자열).

### 9.3 좌표와 동선

- 현장 표 `erp_sites`에는 `address`만 있다. 길찾기·하루 동선 순서(경로 최적화)는 좌표가 있어야 한다.
- 좌표를 얻으려면 주소 → 좌표 변환 API(카카오 로컬 API 등, 키 필요)를 써야 한다. 2B 범위가 아니다. 직원은 검색 링크를 누른 뒤 지도 앱에서 ‘길찾기’를 누르면 된다.
- 하루 방문 순서는 ‘오늘’ 목록의 시간순이면 충분하다. 동선 최적화는 하루 방문이 5건을 넘는 날이 잦아지면 다시 본다.

## 10. 설계 초안(PHASE2B-DESIGN.md)과 대조

2026-12-05 기준 초안 147줄을 읽었다. 초안을 고치지 않고 여기에만 적는다.

| 초안 | 이 조사 | 제안 |
|---|---|---|
| 3장 “저장소·업로드 방식의 최종 선택은 조사 반영 예정”, 잠정안은 단말에서 줄인 이미지를 ERP가 재검증·정제 후 비공개 저장 | 같은 방향이다. 저장소는 새 Vercel Blob 비공개 저장소, 업로드는 서버 경유 `put()` | 1.2~1.4를 반영한다. **환경 변수 접두사와 `storeId` 명시**를 설계에 적는다(1.3). Vercel이 Hobby면 Supabase Storage로 바꾼다(1.5). |
| 3장 “회전을 먼저 적용하고 픽셀로 다시 인코딩해 EXIF/GPS·XMP/IPTC … 제거”, 서버 “정제” | 다시 인코딩은 폰에서 한다. 서버는 이미지 라이브러리가 없다 | 서버 정제를 “JPEG 구조 검사 + APP1·APP13·COM 구간 삭제(재인코딩 없음)”로 적는다(1.4). |
| 3장 보관용 1,600px·장당 512KiB, “작은 보고서용 JPEG” | 1600/0.8은 실제 사진 234~354KB라 512KiB 안이다. 보고서용은 서버에서 만들 수 없다 | 보고서용 **1024px·0.7을 폰에서 같이 만든다**고 적는다(3.3). 형식은 JPEG만(3.1). |
| 3장 “최종 바이트 ≤ 4,194,304”, 방문당 8장 | 1024px 20장도 2.7MiB 안팎 | 그대로. 8장 상한은 넉넉하다. 늘려도 된다. |
| 3장 “사진 읽기는 매번 ERP가 … 검사” | 함수가 `get()`으로 흘려 주는 방식과 맞는다 | 사전 서명 URL을 쓰면 회수할 수 없으니 기본은 함수 경유로 적는다(1.6). |
| 3장 “HEIC 디코딩 실패 시 JPEG로 다시 선택” | 같다. `accept`에 `image/heic`를 넣지 말 것 | `accept="image/*"`, 버튼 둘(촬영/앨범)을 적는다(2.2·2.3). |
| 3장 “통신이 끊기면 미전송 표시 … 같은 요청 키로 재시도” | 같다 | 사진 UUID를 업로드 키로, 탭을 닫아도 남게 할지(IndexedDB)를 정한다(2.5). |
| 1장 PC 월·주 달력, 폰 날짜별 목록 | 같다. 라이브러리 없이 CSS grid | 의존성을 넣지 않는다고 적는다(4.2). 날짜 이동은 연기 창으로만. |
| 2장 반복: 주 1회·월 1회·월 2회(n째 요일·마지막), “격주 수요일과 월 2회를 같은 것으로 간주하지 않는다” | 같은 판단이다. 다만 격주를 표현할 규칙이 없다 | `biweekly`(요일 + 기준 주 월요일, 회차 키 `B/<월요일>`)를 넣을지 정한다. 현장 선택지에 ‘격주’를 더해야 한다(5.1). |
| 2장 주말·공휴일: 원래 날짜 보존 + ‘휴무 확인’, 자료는 10장 참조 | 같은 판단이다. 초안 10장은 아직 없다 | 앞 영업일 제안 버튼(ERPNext 규칙), 천문연 API 주 1회 동기화 + 수동 휴무, 2026 노동절·제헌절 사례를 넣는다(5.3·5.4). |
| 1장 지도 `https://map.naver.com/p/search/{주소}` | 네이버 공식 가이드에는 `nmap://`만 있다 | 카카오 웹 링크를 기본으로, 네이버는 폰 앱 버튼으로(9.2). 네이버 웹 형식을 쓰려면 실기기 확인. |
| 5장 QR 기본 꺼짐 | 같다 | 켤 때 조건 표(7.1)를 설계 10장에 남긴다. 스티커에는 우선 카카오톡 채널 QR. |
| 5장 설문: 월 1회 상한, `/survey#<token>`, GET 무기록, 1~5점 + 200자 | 같다 | 메일에 즉시 기록되는 별 링크를 넣지 않는다는 문장을 더한다(6.3). 응답이 익명이 아님을 화면에 알린다(6.4). |
| 6장 전날 저녁 DM은 99 서버 봇, 별도 크론 없음 | 같다. 필요한 권한이 이미 있다 | 그대로. |

## 11. 확인 필요 목록

1. Vercel 프로젝트 요금제(Hobby/Pro). Hobby면 Blob 고급 작업 월 2,000회를 넘는 순간 30일 정지되고 홈페이지 이미지도 같이 멈춘다. 상업 이용 조건도 있다(2A 조사 15번과 같은 질문).
2. 기존 Blob 저장소가 공개인지 대시보드에서 확인. 지금 프로젝트에 `BLOB_STORE_ID`·OIDC 변수가 이미 있는지 이름만 확인(값은 보지 않음).
3. 새 저장소를 접두사와 함께 연결했을 때 생기는 환경 변수 이름의 정확한 형식.
4. Blob 저장소를 서울(icn1)에 만들 수 있는지와 서울 단가.
5. iPhone 실기기(iOS 17·18 이상): `accept="image/*"`에서 HEIC가 그대로 오는지 JPEG로 오는지, 캔버스 출력에 메타데이터가 없는지, 회전이 맞는지, 24·48메가픽셀 사진을 해독할 때 메모리 문제가 없는지.
6. 안드로이드 크롬 실기기: HEIF로 찍은 사진을 골랐을 때 실패 안내, ‘사진 찍기’ 버튼(`capture`)과 ‘앨범’ 버튼의 동작, `accept`를 좁혔을 때 카메라 메뉴가 사라지는지.
7. iOS 사파리에서 IndexedDB에 Blob 저장(대기열을 탭 닫기 뒤에도 남길 경우).
8. 사전 서명 GET URL을 `<img src>`에 넣어 보이는지(쓰기로 할 경우만).
9. 천문연 특일 정보 API: 활용 신청 승인 방식과 개발계정 일일 한도, `solMonth` 없이 연 단위 조회가 되는지, `_type=json`, 2026년 5/1·7/17·8/17과 임시공휴일이 실제로 나오는지.
10. 사진·보고서 PDF·설문 응답의 보관 기간(대표 결정). 제안은 발송 PDF와 그 사진 5년, 나머지 사진 계약 종료 후 1년, 설문 1년.
11. 고객사(병원·법무법인 등)가 사무실 사진 촬영이나 외부 제공을 제한하는지. 계약서·현장 메모에 남길지.
12. 네이버 지도 웹 주소 `https://map.naver.com/p/search/{주소}`의 동작과, 카카오 `/link/search/`가 폰에서 앱으로 넘어가는지.
13. 설문 응답률. 공개 기준치가 없어 3개월 운영 후 판단.
14. 카카오톡 채널 채팅을 ERP로 가져오는 공식 연동 경로가 있는지(딜러·상담 연동 상품).
15. 알림톡·문자 실제 단가(딜러별 견적)와 발신번호로 쓸 회사 번호. 고객 안내를 열 때만.
16. Supabase 요금제와 Storage용 URL·서비스 키 준비 여부. Vercel이 Hobby로 남을 때만.

## 12. 출처

확인한 날짜는 2026-12-05다. 버전은 같은 날 `npm view` 기준이다.

사진 저장

- Vercel Blob 개요(저장소 단위 공개/비공개, 바꿀 수 없음, 지역): https://vercel.com/docs/vercel-blob
- 비공개 저장소(`get()`으로 흘려 주기, OIDC, 캐시 헤더): https://vercel.com/docs/vercel-blob/private-storage
- 사전 서명 URL(기본 1시간, 최대 7일): https://vercel.com/docs/vercel-blob/vercel-signed-urls
- 클라이언트 업로드(완료 웹훅, 로컬 불가, 재시도 조건, 사용자 지정 접두사): https://vercel.com/docs/vercel-blob/client-upload
- SDK(`handleUpload`는 읽기·쓰기 토큰만, `handleUploadPresigned`, `ttlDays` 1~730, `putImage` OIDC): https://vercel.com/docs/vercel-blob/using-blob-sdk
- 요금·한도(Hobby 포함량과 30일 정지, iad1 예시 단가, 삭제 무료): https://vercel.com/docs/vercel-blob/usage-and-pricing
- 함수 본문 4.5MB: https://vercel.com/docs/functions/limitations
- CLI 저장소 연결(기본 OIDC, `--add-rw-token`): https://vercel.com/docs/cli/storage
- SDK 코드: `node_modules/@vercel/blob` 2.8.2의 `dist/chunk-*.js`(자격 선택 순서, `VERCEL_BLOB_RETRIES` 기본 10), 2.9.0 `dist/create-folder-*.d.ts`(`issueSignedToken`, `presignUrl`)
- Supabase Storage 요금: https://supabase.com/docs/guides/storage/pricing · 전송: https://supabase.com/docs/guides/platform/manage-your-usage/egress · 요금표: https://supabase.com/pricing
- Supabase 서명 업로드 URL(2시간): https://supabase.com/docs/reference/javascript/storage-from-createsigneduploadurl · https://supabase.com/docs/reference/javascript/storage-from-uploadtosignedurl
- Supabase 서명 URL: https://supabase.com/docs/reference/javascript/storage-from-createsignedurl · 파일 한도: https://supabase.com/docs/guides/storage/uploads/file-limits · 재개 업로드: https://supabase.com/docs/guides/storage/uploads/resumable-uploads · 접근 제어: https://supabase.com/docs/guides/storage/security/access-control
- 이 저장소: `server/site-image-routes.ts`, `client/src/components/admin/SiteImagesTab.tsx`(공개 업로드), `server/routes.ts`(문서 `put`, multer 4MB)

폰 사진

- 실험: 헤드리스 크롬 158 + `playwright-core`, `exiftool`, `pdftoppm`·`pdfimages`. 저장소 밖 임시 폴더
- MDN `createImageBitmap`: https://developer.mozilla.org/en-US/docs/Web/API/Window/createImageBitmap · caniuse `imageOrientation`: https://caniuse.com/mdn-api_createimagebitmap_options_imageorientation_parameter · `resizeWidth`: https://caniuse.com/mdn-api_createimagebitmap_options_resizewidth_parameter
- MDN `capture` 속성: https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Attributes/capture
- WebKit iOS 변환 버그·변경: https://auto-bugs.webkit.org/show_bug.cgi?id=239001 · https://lists.webkit.org/pipermail/webkit-changes/2024-March/298760.html · https://bugs.webkit.org/show_bug.cgi?id=303803
- Safari 17+ HEIC 관련 개발자 포럼: https://developer.apple.com/forums/thread/743049 · https://developer.apple.com/forums/thread/743037
- iOS 사진 업로드 EXIF 제거 보고: https://lists.webkit.org/pipermail/webkit-unassigned/2022-December/1075175.html
- Safari 17 HEIC 지원: https://webkit.org/blog/14445/
- browser-image-compression: https://www.npmjs.com/package/browser-image-compression · pica: https://www.npmjs.com/package/pica · idb-keyval: https://www.npmjs.com/package/idb-keyval

보고서 PDF

- pdfkit 코드: `node_modules/pdfkit/js/pdfkit.js`(`class JPEG`의 `DCTDecode`, `parseExifOrientation`, `openImage`)
- sharp: https://www.npmjs.com/package/sharp · jimp: https://www.npmjs.com/package/jimp · @jsquash/jpeg: https://www.npmjs.com/package/@jsquash/jpeg

달력

- FullCalendar React v7(README, 하위 경로 플러그인, Temporal 동반): https://www.npmjs.com/package/@fullcalendar/react · https://fullcalendar.io/docs/react · 업그레이드: https://fullcalendar.io/docs/upgrading-from-v6
- react-big-calendar: https://www.npmjs.com/package/react-big-calendar
- Schedule-X: https://www.npmjs.com/package/@schedule-x/calendar · https://www.npmjs.com/package/@schedule-x/react
- WCAG 2.2 2.5.7: https://www.w3.org/WAI/WCAG22/Understanding/dragging-movements.html
- 번들 측정: esbuild 0.25(저장소 설치본), `--minify`, react·react-dom 외부, `gzip -9`

반복 일정·공휴일

- rrule: https://www.npmjs.com/package/rrule · rrule-temporal: https://www.npmjs.com/package/rrule-temporal · RFC 5545: https://datatracker.ietf.org/doc/html/rfc5545
- ERPNext Maintenance Schedule 코드: https://github.com/frappe/erpnext/blob/develop/erpnext/maintenance/doctype/maintenance_schedule/maintenance_schedule.py
- Jobber 공휴일 커뮤니티: https://community.getjobber.com/discussions/life-and-family/how-does-your-recurring-service-business-handle-holidays/11623 · 방문 옮기기: https://help.getjobber.com/en/articles/move-visits-legacy-schedule/
- ServiceTitan 반복 서비스 이벤트: https://help.servicetitan.com/docs/manage-recurring-service-events · 공휴일 관련 사용자 글: https://community.servicetitan.com/t5/Call-Booking/Job-Due-Dates-Not-Showing-Accurately-When-Pulling-from/td-p/41680
- 한국천문연구원 특일 정보: https://www.data.go.kr/data/15012690/openapi.do
- 2026 노동절·제헌절 공휴일: https://www.mt.co.kr/policy/2026/04/28/2026042808250174216 · https://mobile.newsis.com/view/NISX20260428_0003608893 · https://www.moel.go.kr/news/enews/report/enewsView.do?news_seq=19193 · https://www.wikitree.co.kr/articles/1134027
- @hyunbinseo/holidays-kr: https://www.npmjs.com/package/@hyunbinseo/holidays-kr · https://github.com/hyunbinseo/holidays-kr

설문

- Jobber 작업 후속 메일·설문: https://help.getjobber.com/es/articles/job-follow-ups/ · https://help.getjobber.com/hc/en-us/articles/115009739988 · https://academy.getjobber.com/articles/mastering-customer-feedback-surveys/
- ServiceTitan 작업 완료 설문: https://help.servicetitan.com/construction/docs/enable-job-completion-surveys-text-and-or-email
- Qualtrics 건별 설문: https://qualtrics.com/support/customer-experience-features/customer-experience-dashboards/transactional-surveys/
- SurveyMonkey CSAT 예시: https://www.surveymonkey.com/learn/csat-survey-examples/
- 메일 스캐너·미리보기 봇: 2A 조사 8.4의 출처

알림

- 알림톡 안내: https://kakaobusiness.gitbook.io/main/ad/bizmessage/notice-friend · 템플릿 검수: https://kakaobusiness.gitbook.io/main/ad/infotalk/audit
- 솔라피 단가: https://solapi.com/pricing · 발신번호 등록: https://solapi.com/guides/senderid
- 이 저장소: `server/slack/subscription-notices.ts`, `server/slack/approvals.ts`, `docs/erp/slack-app-manifest.yml`, `shared/erp-schema.ts`(`slack_user_id`)

지도

- 카카오맵 URL 패턴: https://apis.map.kakao.com/web/guide/
- 네이버 지도 URL Scheme: https://guide.ncloud-docs.com/docs/application-maps-url-scheme-vpc
