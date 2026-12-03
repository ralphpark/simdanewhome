# ERP 2A 조사 — CRM·견적서 PDF·전자 서명·구독·구글 드라이브

작성 2026-12-03. 설계가 아니라 조사다. 저장소 코드는 수정하지 않았다. `.env`와 비밀 파일은 읽지 않았고 DB에 접속하지 않았다. PDF·번들 실험은 저장소 밖 임시 폴더에서 했다. 공식 문서나 실험으로 확인하지 못한 항목은 **확인 필요**다.

기준은 [ROADMAP.md](ROADMAP.md) 2·3·4·5장, 빌드 [script/vercel-build.mjs](../../script/vercel-build.mjs), 서버 [server/app.ts](../../server/app.ts), 메일 [server/email.ts](../../server/email.ts), 크론 [vercel.json](../../vercel.json)이다. 같은 시각 아스트라가 [PHASE2A-DESIGN.md](PHASE2A-DESIGN.md)를 쓰고 있다. 이 문서는 그 파일을 고치지 않는다. 초안과 다르거나 초안에 빠진 점은 9장에 모았다.

## 0. 결론 — 추천안

| 항목 | 추천 | 버전 고정 | 이유 |
|---|---|---|---|
| 1. 서버 PDF | **pdfkit**으로 견적서·계약서·증명 쪽을 그린다. 완료본을 합치고 서명 그림을 얹는 일만 **pdf-lib**가 한다. pdf-lib에는 글꼴을 넣지 않는다. 글꼴은 Pretendard TTF 원본을 함수에 싣는다. | `pdfkit` 0.21.0, `pdf-lib` 1.17.1, Pretendard 1.3.9 (`@pdf-lib/fontkit`은 쓰지 않음) | 실험 결과 pdfkit의 한글은 정확했고 60~200행 표가 0.2~0.3초였다. pdf-lib에 한글 글꼴을 넣은 세 방식은 모두 깨졌다(1.2). 헤드리스 크롬은 필요 없다. |
| 2. 전자 서명 법적 근거 | 당사자가 약정으로 고른 전자서명(전자서명법 제3조 제2항)으로 처리한다. 증명 기록 12항목을 남기고 완료본과 기록을 **계약 종료 뒤 10년** 보관한다. | — | 2020년 개정으로 공인전자서명의 우월한 효력이 사라졌다. 효력은 인정되지만 추정력이 없어, 다툼이 나면 기록으로 입증해야 한다. |
| 3. 손 서명 입력 | 의존성 없이 `<canvas>`와 Pointer Events로 만든다. 같은 화면에 **타자 서명**(이름 입력)을 대안으로 둔다. | 없음 (대안 `signature_pad` 5.1.8) | 60줄 안팎으로 된다. 증거력은 선 모양보다 증명 기록에서 나온다. |
| 4. 구글 드라이브 여러 계정 | OAuth 웹 서버 흐름을 쓰고 범위는 `drive.file` + `openid` + `email`로 한다. 동의 화면은 **외부(External) + 프로덕션 게시**로 둔다. REST는 `fetch`로 직접 부른다. | 패키지 없음 (`googleapis` 190.0.0은 쓰지 않음) | 세 범위가 모두 비민감이라 앱 검증 없이 게시할 수 있다. 게시하면 테스트 모드의 7일 만료가 없다. `googleapis`는 압축 해제 246MB다. |
| 5. 메일 | 기존 카페24 SMTP를 유지한다. 서명 요청 메일은 **링크만**, 완료 메일에만 PDF를 붙인다. DMARC 기록을 추가하고 DKIM 서명 여부를 확인한다. **nodemailer를 10.6.3으로 올린다.** | `nodemailer` 10.6.3 | 설치된 7.0.10에 high 등급 권고가 걸려 있다(주소 파서 DoS, 수신자 오인 등). 7→10의 호환성 깨짐은 이 저장소 사용 방식에 거의 닿지 않는다. |
| 6. 칸반 끌어 옮기기 | 의존성 없이 만든다. PC는 HTML 끌어 놓기를 쓰고, 모든 카드에 **‘단계 이동’ 선택**(설치된 Radix Select)을 둔다. 폰과 키보드는 이 선택으로 옮긴다. | 없음 (대안 `@dnd-kit/core` 6.3.1 + `@dnd-kit/sortable` 10.0.0) | WCAG 2.2의 2.5.7은 끌기 외의 단일 포인터 대안을 요구한다. 그 대안이 있으면 폰 끌기는 덤이다. 단계 사이 이동만 필요하면 라이브러리가 할 일이 없다. |
| 7. 구독 청구 자동 초안 | `vercel.json` `crons`에 **별도 항목**을 추가한다(`0 0 * * *`, KST 09시). 고유 키 `(contract_id, supply_month)`와 advisory lock을 쓰고, 밀린 달을 따라잡게 한다. 날짜는 민법 제160조 규칙을 따른다. | 패키지 없음 (`date-fns` 3.6.0 설치됨) | Vercel은 같은 크론을 두 번 부르거나 건너뛸 수 있다고 문서에 적는다. 멱등과 따라잡기가 둘 다 필요하다. |
| 8. 공개 서명 페이지 | 32바이트 토큰을 **URL 프래그먼트**(`#`)로 보내고 DB에는 SHA-256만 둔다. GET은 상태를 바꾸지 않는다. DB 공유 속도 제한을 두고, `no-store`·`no-referrer`·`X-Robots-Tag: noindex`·CSP를 붙인다. **채널톡 스크립트를 이 페이지에서 뺀다.** | — | 프래그먼트는 서버 로그·Referer·미리보기 봇에 가지 않는다. 지금 SPA 셸은 `/erp`가 아닌 경로에서 채널톡을 띄운다. 그 스크립트는 `location.hash`를 읽을 수 있다. |

설계에 바로 넣을 것:

1. 빌드 스크립트 세 곳을 같이 바꿔야 pdfkit이 묶인 함수에서 돈다. 배너의 `createRequire` 이름을 바꾸고, `unicode-properties/data.trie`와 글꼴 파일을 `api.func`에 복사한다. 문서는 `new PDFDocument({ font: <한글 TTF 경로> })`로 연다(1.4).
2. pdfkit의 내장 `doc.table()`은 쓰지 않는다. 60행에 8.9초가 걸렸다. 행을 직접 그리면 0.2초다(1.3).
3. 서명 요청 링크는 `/sign#<token>`으로 하되, 서명 페이지에는 채널톡·외부 글꼴을 싣지 않는다(8.3).
4. 드라이브 계정 식별자(`sub`)를 받으려면 `drive.file`만으로는 안 된다. `openid email`을 같이 요청한다(4.2).
5. nodemailer 업그레이드를 2A 메일 기능보다 먼저 한다(5.2).

## 1. 서버 PDF 생성

### 1.1 후보 비교

| 후보 | 버전·상태 | 한글·글꼴 | 기존 PDF 수정 | 번들(최소화) | 판단 |
|---|---|---|---|---|---|
| `pdfkit` | 0.21.0, 2026-11-20 갱신, MIT. 의존성 fontkit 3·linebreak 등 | fontkit으로 OTF/TTF를 넣고 쓴 글자만 부분 집합으로 넣는다. 실험에서 정확했다. | 못 한다. 새 문서만 만든다. | 468KB | **채택**(그리기) |
| `pdf-lib` | 1.17.1, **2022-05 이후 새 판 없음**, MIT | `@pdf-lib/fontkit` 1.1.1(2022)이 필요하다. 실험에서 한글이 깨졌다. | 된다. 불러오기, 쪽 복사, 그림 얹기, 저장. | pdfkit과 함께 982KB | **채택**(합치기·그림만) |
| `@react-pdf/renderer` | 4.9.2, 2026-11-26, MIT. 내부에서 pdfkit 0.21.0과 yoga 레이아웃을 쓴다 | 한글 정확. 60행 표 첫 실행 0.6초, 두 번째 0.33초. 쪽 나눔이 자동이다. | 못 한다. | 1.49MB | 보류. JSX 서식과 자동 쪽 나눔이 편하지만 pdfkit 번들 문제(1.4)를 그대로 안고 무게가 더해진다. |
| 헤드리스 크롬 (`puppeteer-core` 26.0.0 + `@sparticuz/chromium` 158.0.0) | 활발 | 시스템 글꼴이 없어 한글 글꼴을 따로 넣어야 한다. | 못 한다. | 크롬 바이너리 수십 MB | 제외. 견적서 한 장에 브라우저를 띄울 이유가 없다. |
| `@cantoo/pdf-lib` | 2.11.1, 2026-09, pdf-lib의 유지보수 포크 | 시험하지 않았다. | 된다. | 압축 해제 26MB | pdf-lib 1.17.1에 고칠 수 없는 문제가 생기면 그때 본다. |

pdf-lib가 4년째 새 판이 없다. 그래도 이 용도는 불러오기·쪽 복사·PNG 얹기·저장뿐이고 글꼴을 쓰지 않는다. `npm audit`에서 pdfkit·pdf-lib·react-pdf 쪽 취약점은 0건이었다(2026-12-03).

### 1.2 실험: pdf-lib에 한글 글꼴을 넣으면 깨진다

견적서 원본(pdfkit, 2쪽)에 증명 쪽을 붙이는 세 방식을 같은 문장으로 비교했다. 문장에는 `똠방각하 뷁 햏` 같은 드문 글자도 넣었다. 결과는 `pdftoppm`으로 그림을 떠서 눈으로 봤다.

| 방식 | 결과 |
|---|---|
| A. pdfkit으로 증명 쪽 PDF를 따로 만들고 pdf-lib `copyPages`로 붙인다. 서명 PNG는 pdf-lib `drawImage` | **정상.** 3쪽, 102KB, 0.2~0.3초. 글자 추출도 정상이다. |
| B. pdf-lib + `@pdf-lib/fontkit`, `subset: true` | OTF(CFF) 글꼴은 `Not a CFF Font`로 멈춘다. TTF 글꼴은 저장은 되는데 **글자 대부분이 그려지지 않는다.** 그런데 `pdftotext`로 뽑은 글자는 정상이라, 글자 추출로만 검사하면 놓친다. |
| C. `subset-font`(HarfBuzz)로 미리 줄인 글꼴을 `subset: false`로 넣는다 | 글자는 보이지만 `:`·`-` 뒤 글자 간격이 벌어지고, 글자 추출이 깨진다. |

그래서 pdf-lib에는 글꼴을 주지 않는다. 글자가 들어가는 쪽은 전부 pdfkit이 만들고, pdf-lib는 합치기와 그림만 맡는다. 검수 때는 글자 추출이 아니라 **그림으로 떠서** 확인한다.

### 1.3 실험: 표·여러 쪽·직인·속도

- 직인은 투명 PNG를 `doc.image()`로 얹었다. 알파 채널이 그대로 나왔다.
- pdfkit 0.21의 `doc.table()`은 행 수에 비례해 느렸다. 10행 2.3초, 30행 4.9초, 60행 8.9초였다. 쓰지 않는다.
- 행을 직접 그렸다. `heightOfString`으로 행 높이를 재고, 아래 여백을 넘으면 `addPage()`하고 머리글 행을 다시 그린다. 60행 0.2~0.3초, 200행 0.25초였다. 쪽 번호(`n / 전체`)는 `bufferPages: true`로 모아 두었다가 마지막에 `switchToPage`로 찍는다.
- 같은 내용에서 TTF가 OTF보다 PDF가 작았다. 60행 기준 TTF 10.7KB, OTF(CFF) 32.6KB다. 메일 첨부가 작아지므로 TTF를 쓴다.
- 측정은 이 맥의 Node 26에서 했다. 운영 함수는 Node 24(`nodejs24.x`)다. 번들을 다른 폴더에서 처음 불러오는 데 0.09~0.17초, 첫 문서 0.09~0.17초, pdf-lib 합치기 0.02초였다. Vercel 콜드 스타트 실측은 **확인 필요**다.
- 함수 기본 제한 시간은 300초다. 응답 본문 한도는 4.5MB다. 견적서·완료본은 100KB 안팎이라 걸리지 않는다.

### 1.4 묶인 함수에서 pdfkit을 돌리려면 (실험으로 확인)

이 저장소는 Express 전체를 esbuild로 `index.mjs` 한 파일로 묶는다. 그대로 pdfkit을 넣으면 세 군데서 실패했다.

1. **배너 이름 충돌.** 빌드 배너가 `import { createRequire } from "node:module"`를 넣는다. 그런데 pdfkit의 ESM 번들도 `createRequire`를 가져와서 `Identifier 'createRequire' has already been declared`로 시작조차 못 한다. 배너를 `import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);`로 바꾸면 해결된다. 최소화 빌드에서는 이 오류가 가려졌다가 아래 2·3번에서 멈췄다.
2. **`data.trie`.** `unicode-properties` 2.0.2의 Node 진입점이 실행 중에 `new URL('./data.trie', import.meta.url)`을 읽는다. 묶인 뒤에는 `api.func/data.trie`를 찾는다. 빌드에서 `node_modules/unicode-properties/data.trie`를 `api.func/`에 복사하면 된다.
3. **표준 글꼴.** pdfkit은 문서를 만들 때 기본 글꼴 Helvetica를 패키지 폴더에서 읽는다. 묶이면 없다. pdfkit 0.21의 오류 문구가 해결책을 알려 준다. `new PDFDocument({ font: <한글 TTF 경로> })`로 기본 글꼴을 바꾸거나, `pdfkit/standard-fonts/Helvetica`를 가져와 `registerStdFonts()`에 넘긴다. 한글 문서에는 앞의 방법이면 충분하다.

세 가지를 고친 번들은 다른 폴더에서 한글 PDF를 만들고 pdf-lib로 쪽을 붙였다. `@react-pdf/renderer`를 묶었을 때도 같은 2·3번 오류가 났다. 글꼴 파일(아래)도 같은 방식으로 `api.func/fonts/`에 복사하고 `new URL('./fonts/…', import.meta.url)`로 읽는다. 로컬 `tsx` 개발 서버에서는 셋 다 문제가 되지 않는다.

### 1.5 한글 글꼴

| 글꼴 | 라이선스 | 파일(Regular / Bold) | 판단 |
|---|---|---|---|
| Pretendard 1.3.9 (2023-11, 최신) | SIL OFL 1.1, 예약 글꼴 이름 ‘Pretendard’ | TTF 2.73MB / 2.66MB, OTF 1.57MB / 1.58MB | **채택.** 홈페이지가 이미 같은 판을 쓴다(`client/index.html`). |
| Noto Sans KR | SIL OFL 1.1 | — | 대안. 홈페이지 머리에도 구글 폰트로 들어 있다. |

- PDF 안에 **부분 집합으로 넣는 것**은 OFL FAQ가 허용한다. 문서의 라이선스도 바뀌지 않는다.
- 함수에 싣는 파일을 미리 줄이지 않는다. 줄인 글꼴 파일을 ‘Pretendard’ 이름으로 배포하면 OFL의 예약 이름 조건(수정본은 이름을 바꿔야 함)에 걸릴 수 있다. 또 KS X 1001 2,350자로 줄이면 `햏` 같은 글자가 빠진다. 고객 이름·상호에 드문 글자가 올 수 있다. 원본 TTF 두 개(약 5.4MB)를 그대로 싣고 pdfkit이 문서마다 쓴 글자만 넣게 한다. 함수 한도(250MB) 대비 작다.
- 긴 한글 상호의 줄바꿈 모양은 확인하지 않았다. pdfkit은 UAX #14 규칙으로 줄을 나눈다. 한글 음절 사이에서도 끊길 수 있다. **확인 필요**: 실제 상호 20자 이상으로 표 칸 줄바꿈을 그림으로 본다.

### 1.6 완료본 만드는 순서 (같은 두 라이브러리로 된다)

1. 승인한 판의 원본 PDF 바이트를 고정하고 SHA-256을 잰다. 고객이 본 파일이 이 바이트다.
2. 서명 제출 시 pdfkit으로 증명 쪽 PDF를 만든다. 서명 그림, 서명자, 시각, IP, 기기, 동의 문안 판, 원본 해시를 넣는다(2.3).
3. pdf-lib로 원본을 불러 서명란 좌표에 서명 PNG를 얹고(`drawImage`), 증명 쪽을 `copyPages`로 뒤에 붙여 저장한다. 원본 쪽의 내용 스트림은 그대로 복사되고 그림은 위에 덧붙는다. 서명란 좌표는 pdfkit 서식이 그릴 때 기록해 둔다.
4. 완료본 바이트의 SHA-256을 다시 재서 **파일 밖**(DB 원장·활동 기록·완료 메일 본문)에 남긴다. 증명 쪽은 자기 자신이 들어간 파일의 해시를 담을 수 없다.

pdf-lib의 `save()`는 증분 갱신이 아니라 파일을 새로 쓴다. 그래서 완료본 안에서 원본 바이트를 그대로 꺼낼 수는 없다. 원본 파일을 따로 보관하고 해시로 대조한다. PAdES 같은 암호학적 PDF 서명은 법이 요구하지 않는다(2장). 필요해지면 그때 붙인다.

## 2. 전자 서명의 법적 근거 (한국)

### 2.1 법 조문

- **전자서명법**(2020-06-09 전부개정, 2020-12-10 시행). 공인인증서와 공인전자서명 제도를 없앴다.
  - 제2조 제2호: 전자서명이란 서명자의 신원, 그리고 서명자가 해당 전자문서에 서명했다는 사실을 나타내는 데 쓰려고 전자문서에 붙이거나 논리적으로 결합한 전자적 형태의 정보다.
  - 제3조 제1항: 전자서명은 전자적 형태라는 이유만으로 서명·서명날인·기명날인으로서의 효력이 부인되지 않는다.
  - 제3조 제2항: 법령이나 **당사자 간의 약정**에 따라 서명 방식으로 전자서명을 선택한 경우, 그 전자서명은 서명·서명날인·기명날인의 효력을 가진다.
- **전자문서 및 전자거래 기본법.** 제4조는 전자문서가 전자적 형태라는 이유만으로 효력이 부인되지 않는다고 정한다. 제4조의2는 전자문서의 서면 요건을 정한다. 내용을 열람할 수 있고, 작성·송수신·저장 당시의 형태 또는 재현 가능한 형태로 보존되어 있으면 서면으로 본다. 제5조는 전자문서 보관으로 법령상 문서 보관을 갈음하는 요건이다. 열람할 수 있고, 작성·송수신 당시 형태로 보존되거나 재현할 수 있으며, 작성자·수신자·송수신 일시 정보가 있으면 그것도 보존해야 한다.

이 셋으로 견적서·계약서의 온라인 서명은 서명으로서 효력을 가진다. 다만 개정 전 공인전자서명에 있던 **추정력이 없다.** 고객이 “내가 서명하지 않았다”거나 “그 내용이 아니었다”고 다투면 심다가 입증해야 한다. 사문서는 진정함을 증명해야 하고(민사소송법 제357조), 본인의 서명·날인이 있으면 진정한 것으로 추정한다(제358조). 화면에 그린 서명 그림이 제358조의 ‘서명’에 해당해 추정을 받는지는 해설마다 다르다. **확인 필요**(법률 자문). 그래서 아래 증명 기록이 효력의 실제 근거가 된다.

조문은 위키·해설 사이트에서 같은 문구를 두 곳 이상 확인했다. 국가법령정보센터 원문 대조는 **확인 필요**다. 특히 전자문서법 제4조의2와 제5조의 현행 문구가 출처마다 섞여 있다.

공공기관·관공서 계약이나 법령이 특정 인증 방식을 요구하는 경우는 그 방식을 따른다. ROADMAP 4장대로 그런 건은 기관 방식이나 외부 서비스(모두싸인 등)를 쓴다.

### 2.2 다른 서비스가 남기는 감사 추적

| 서비스 | 공식 자료에서 확인한 항목 | 해시 |
|---|---|---|
| 모두싸인 | 전자계약 진행 이력과 시간, IP 주소, 서명 요청자, 서명자, 문서 정보. 완료 문서와 함께 ‘감사 추적 인증서’를 보낸다. | 공식 자료에 없음. **확인 필요** |
| 글로싸인 | 완료 계약서를 감사추적인증서와 함께 교부한다는 기사뿐이다. 항목 목록은 공개 자료에 없다. | **확인 필요** |
| Odoo Sign | 문서 상세(요청 생성 시각·생성자, 파일명, 서명자 수, 문서 고유 해시), 서명자 목록(확인 수단, 서명자별 해시), 서명 이벤트와 **열람 기록**의 시각·IP·지리 위치. 완료 증명서를 모든 서명자에게 메일로 보낸다. 기본 본인 확인은 메일의 고유 링크, 추가로 SMS 코드. | 서명 시점 내용과 서명자를 잇는 해시, 문서 해시 |
| Dropbox Sign | 제출부터 완료까지의 이벤트 시각. 감사 기록에 PDF 해시를 넣어 변조를 판별한다. 거래 기록 자체도 해시로 보호한다. | 있음 |

### 2.3 심다가 남길 증명 기록 (추천)

증명 쪽과 DB 원장에 같이 남긴다. 증명 쪽에 다 넣기 어려운 원문(전체 User-Agent 등)은 원장에만 둔다.

1. 문서: 견적 번호·판, 파일명, **원본 PDF SHA-256**, 요청 생성 시각과 요청자(직원), 발송 승인자와 승인 시각
2. 수신처: 승인 때 고정한 고객 이메일, 메일 접수 시각(SMTP 응답), 메시지 ID
3. 열람: 고객이 ‘내용 보기’를 누른 시각(KST·UTC), IP, User-Agent. 여러 번이면 전부
4. 서명자 확인 수단: ‘이메일 링크’(선택 시 ‘+ 문자 인증’)
5. 서명자 입력: 실명, 소속·직위(법인 고객의 권한 표시)
6. 서명: 그린 서명 PNG 또는 타자 서명 문자열, 입력 방식 표시
7. 동의: 동의 문안 전문과 판 번호, 체크 시각
8. 제출 시각(서버 시각, KST·UTC), IP, User-Agent
9. 완료본 SHA-256 (파일 밖에만)
10. 완료본 송달: 고객·회사 메일 접수 시각, 드라이브 저장 시각과 파일 ID
11. 취소·만료·재발송 이력
12. 개인정보 처리 고지 판(수집 항목·목적·보존 기간)

시각은 서버 시각만 쓴다. 브라우저 시각은 믿지 않는다. IP는 Vercel이 덮어쓴 `X-Forwarded-For`에서 Express가 얻는 `req.ip`를 쓴다. 이 저장소의 `clientAddress`(`server/erp/mcp/transport.ts`)가 이미 그렇게 한다.

### 2.4 보관 기간

| 근거 | 대상 | 기간 |
|---|---|---|
| 상법 제33조 | 상업장부, 영업에 관한 중요서류 / 전표 등 | 10년 / 5년. 장부 폐쇄일부터 |
| 국세기본법 제85조의3 | 거래 장부와 증빙서류 | 법정신고기한이 지난 날부터 5년(역외거래 7년) |
| 민법 제162조, 상법 제64조 | 채권 소멸시효 | 일반 10년, 상사채권 5년 |

계약서와 그 서명 증명은 ‘영업에 관한 중요서류’로 보고 **계약 종료일이 속한 회계연도 장부 폐쇄 후 10년**을 기본으로 둔다. 원본 PDF, 완료본, 서명 그림, 증명 원장을 같은 기간 보관한다. 견적만 보내고 서명하지 않은 건은 더 짧게 둘 수 있다. 기간은 설계 결정이다. IP·기기·서명 그림은 개인정보이므로 서명 화면에서 수집 항목·목적·보존 기간을 알린다. 기간이 지나면 파기한다(개인정보 보호법 제21조). 보관 기간을 대표가 확정하는 것은 **확인 필요**다.

### 2.5 메일 링크만으로 본인을 확인할 때의 한계와 보완

메일 링크는 “그 시각에 그 메일함을 열 수 있었던 사람”만 증명한다. Odoo도 기본 확인을 이렇게 설명한다.

- 메일이 전달되거나 공용 메일함이면 다른 사람이 서명할 수 있다.
- 법인 고객이면 서명자가 회사를 대표할 권한이 있는지 알 수 없다.
- 메일 보안 스캐너가 링크를 먼저 열 수 있다(8.4).

보완은 비용 순서로 이렇다.

1. 서명자가 실명과 소속·직위를 직접 입력한다. 담당자가 미리 적은 이름과 다르면 표시만 한다(2A 기본).
2. 직원이 전화나 메신저로 “보낸 메일로 서명하셨는지” 확인하고 그 사실을 활동 기록에 남긴다(2A 기본, 금액이 크거나 첫 거래일 때).
3. 문자 인증번호. 휴대폰 점유를 증명한다. 문자 발송 서비스와 비용이 필요하다. ROADMAP의 ‘나중: 문자·알림톡’과 같이 연다(선택).
4. 공공·대형 계약은 PASS·카카오 같은 인증서 서명이나 모두싸인 등 외부 서비스를 쓴다(ROADMAP 4장).

## 3. 손 서명 입력

### 3.1 추천: canvas + Pointer Events

의존성 없이 60줄 안팎이다. 지켜야 할 것은 이렇다.

- 캔버스에 CSS `touch-action: none`을 준다. 없으면 폰에서 그리는 대신 화면이 스크롤된다.
- `pointerdown`에서 `setPointerCapture`, `pointermove`에서 선을 잇고, `pointerup`·`pointercancel`에서 끝낸다. 마우스·손가락·펜이 같은 코드로 된다.
- `devicePixelRatio`만큼 캔버스 내부 해상도를 키운다. 안 그러면 레티나 화면에서 선이 흐리다.
- 획을 점 배열로 저장해 둔다. 화면을 돌리거나 크기가 바뀌면 다시 그린다. 캔버스는 크기를 바꾸면 지워진다.
- 360px 폰에서 좌우 16px 여백이면 캔버스 너비 328px, 높이 160px 정도다. ‘지우기’ 버튼과 빈 서명 막기(획 0개)를 둔다.
- 내보내기는 PNG로 한다. 서버는 크기 상한, 실제 PNG 디코딩, 최소 획 수를 다시 검사한다(설계 초안 3장과 같다).

`signature_pad` 5.1.8(2026-11-27, MIT, 의존성 없음, 최소화 16KB, gzip 4.8KB)은 베지어 곡선과 속도에 따른 선 굵기로 서명이 더 자연스럽다. 직접 만든 선이 각져서 불만이 나오면 그때 바꾼다. API(`isEmpty`, `toDataURL`, `toData`/`fromData`)가 위 목록과 같은 일을 한다.

### 3.2 접근성 — 타자 서명

손으로 그리기 어려운 사람(화면 낭독기, 운동 장애, 키보드 사용자)을 위해 같은 화면에 ‘이름 입력으로 서명’을 둔다. 전자서명법 제2조의 전자서명은 형태를 가리지 않는다. 이름을 입력하고 동의 체크를 한 것도 서명자와 서명 사실을 나타내는 정보다. 증명 쪽에는 ‘타자 서명’으로 표시하고, 입력한 이름을 Pretendard로 찍는다. 동의 체크·이름·버튼은 모두 기본 HTML 요소라 키보드로 된다. 캔버스에는 `role="img"`와 “손가락이나 마우스로 서명하세요. 어렵다면 아래 이름 입력을 쓰세요” 같은 안내 라벨을 단다.

## 4. 구글 드라이브 여러 계정

### 4.1 결론

- OAuth 2.0 웹 서버 흐름. 서버가 코드를 교환하고 갱신 토큰을 AES-256-GCM으로 암호화해 계정별로 저장한다.
- 범위: `https://www.googleapis.com/auth/drive.file`, `openid`, `email`. 셋 다 **비민감** 범위다.
- 동의 화면: 사용자 유형 **외부**, 게시 상태 **프로덕션**. 비민감 범위만이면 민감·제한 범위 검증 대상이 아니다. 테스트 모드의 7일 만료가 없다.
- REST는 `fetch`로 직접 부른다. 패키지를 넣지 않는다.

### 4.2 OAuth 흐름에서 정할 값

| 매개변수 | 값 | 이유 |
|---|---|---|
| `access_type` | `offline` | 갱신 토큰은 이 값일 때만 나온다. |
| `prompt` | `select_account consent` | 계정 고르기 화면을 항상 띄워 여러 계정을 하나씩 붙인다. `consent`가 없으면 이미 동의한 계정은 갱신 토큰을 다시 주지 않는다. |
| `scope` | `openid email https://www.googleapis.com/auth/drive.file` | `drive.file`만으로는 어느 계정인지 알 수 없다. `openid`가 있어야 토큰 응답의 ID 토큰에 안정적 식별자 `sub`와 `email`이 온다. ID 토큰은 구글 토큰 엔드포인트에서 HTTPS로 직접 받았으므로 서명 검증 라이브러리 없이 내용을 쓸 수 있다(구글 OpenID Connect 문서). |
| `include_granted_scopes` | `true` | 나중에 범위를 넓힐 때 기존 범위를 합친다. |
| `state` | 일회용, 세션·직원·만료에 묶음 | CSRF 방지. 설계 초안과 같다. |
| PKCE | 설계 초안은 사용 | 웹 서버 흐름 문서에는 `code_challenge`가 나오지 않는다. 기밀 클라이언트에서 받는지 **확인 필요**. |

계정은 `sub`로 한 줄만 둔다. 같은 계정을 다시 연결하면 토큰을 교체한다. 그래야 아래 100개 한도에 닿지 않는다.

### 4.3 갱신 토큰 수명

구글 OAuth 개요 문서가 든 만료 사유는 다음과 같다.

- 사용자가 앱 권한을 회수했다.
- **6개월 동안 쓰지 않았다.**
- 비밀번호를 바꿨고 토큰에 Gmail 범위가 있다. 이 앱에는 해당하지 않는다.
- 계정당 살아 있는 갱신 토큰 수가 한도를 넘었다. **OAuth 클라이언트 하나, 구글 계정 하나당 100개**다. 넘으면 가장 오래된 토큰이 경고 없이 무효가 된다.
- 사용자가 기한부 접근을 허용했고 그 기한이 지났다(이때 응답에 `refresh_token_expires_in`이 온다).
- Workspace 관리자가 해당 서비스를 제한했다(`admin_policy_enforced`).
- 외부 사용자 유형 + **테스트** 게시 상태면 동의 후 **7일**에 만료된다. 범위가 이름·이메일·프로필뿐이면 예외지만, `drive.file`이 들어가면 예외가 아니다.

그래서 프로덕션으로 게시한다. 토큰 갱신이 `invalid_grant`로 실패하면 그 계정을 ‘다시 연결 필요’로 표시한다. 6개월 미사용 만료는 하루 한 번 크론에서 액세스 토큰을 한 번 받아 두면 피할 수 있다. 할지는 설계 결정이다.

### 4.4 사용자 유형 고르기

| 유형 | 조건 | 심다 |
|---|---|---|
| 외부(External) + 프로덕션 | 모든 구글 계정. 민감·제한 범위가 없으면 검증 없이 게시 가능 | **추천.** 회사 공용·대표 개인 Gmail·직원 계정을 모두 붙일 수 있다. |
| 외부 + 테스트 | 테스트 사용자 100명, **7일 만료** | 개발 중에만 |
| 내부(Internal) | 프로젝트가 구글 Workspace 조직에 속해야 하고, 그 조직 계정만 | 개인 Gmail을 못 붙인다. simda.kr 메일은 카페24라 Workspace가 아닌 것으로 보인다(MX `spam.cafe24.com`). |
| 개인(Personal) | 앱을 만든 계정 **하나만**. 검증·7일 만료·미확인 경고 없음. 한 번 고르면 못 바꾼다 | 여러 계정이 목적이라 맞지 않는다. |

프로덕션 동의 화면에 로고를 올리면 브랜드 검증을 거쳐야 이름·로고가 보인다. 로고 없이 게시했을 때 동의 화면에 무엇이 보이는지(앱 이름, 경고 여부)는 **확인 필요**다. 구글 문서는 민감·제한 범위를 요청할 때만 ‘확인되지 않은 앱’ 경고를 띄운다고 적는다.

### 4.5 `drive.file`로 되는 것과 안 되는 것

| 된다 | 안 된다 |
|---|---|
| 앱이 만든 파일·폴더를 읽고 쓰고 지운다(예: 계정마다 ‘심다 ERP’ 폴더와 그 안의 견적서·완료본). | 사용자가 고르지 않은 기존 파일의 목록·내용을 본다. |
| 사용자가 Picker로 고른 파일을 읽고 고친다. 고르는 순간 접근이 생긴다. | Picker로 고른 **폴더 안의 기존 파일**을 읽는다. 폴더 객체만 접근이 생긴다는 보고가 여러 건 있다. |
| Picker로 고른 폴더에 새 파일을 만든다. 커뮤니티 보고로는 된다. **확인 필요**(직접 시험). | 파일을 다른 폴더로 옮기는 일을 Picker에서 한다. Picker는 고르기·올리기만 한다. 옮기기는 Drive API로 한다. |

기본은 앱이 계정마다 ‘심다 ERP’ 폴더를 만들어 거기에 저장하는 것이다. 이 방식은 `drive.file`에서 확실히 된다. 공유 드라이브에 저장하려면 요청에 `supportsAllDrives=true`를 붙인다. 폴더 전체 탐색이 필요해지면 ROADMAP 3장대로 그때 범위를 넓힌다. `drive.readonly`·`drive`는 제한 범위라 보안 평가가 붙는다.

### 4.6 Google Picker 쓰는 법

- 스크립트: `https://apis.google.com/js/api.js`를 불러 `gapi.load('picker', …)`. 서버가 토큰을 주면 GIS(`accounts.google.com/gsi/client`)는 필요 없다.
- `new google.picker.PickerBuilder()`에 넣을 것:
  - `setOAuthToken(액세스 토큰)`: 이 토큰의 계정으로 Picker가 열린다. 계정을 바꾸려면 그 계정의 토큰을 넣으면 된다. 서버가 해당 연결의 갱신 토큰으로 1시간짜리 액세스 토큰을 받아, 연결 소유 직원에게만 `no-store`로 준다(설계 초안 5장과 같다).
  - `setDeveloperKey(API 키)`: 브라우저에 공개되는 키다. 구글 콘솔에서 **HTTP 리퍼러 제한**(`https://simda.kr/*`, `https://docs.google.com/*`)과 **API 제한**(Google Picker API, Google Drive API)을 건다. `docs.google.com/*`를 빼면 Picker가 “API developer key is invalid”를 띄운다.
  - `setAppId(클라우드 프로젝트 번호)`: 프로젝트 ID가 아니라 **번호**다. 이게 맞아야 고른 파일에 `drive.file` 접근이 생긴다.
  - 보기: `DocsView`. 폴더를 고르게 하려면 `setIncludeFolders(true)`, `setSelectFolderEnabled(true)`.
- 폰 브라우저(특히 iOS 사파리)에서 Picker가 정상으로 뜨는지는 공식 문서에 언급이 없다. **확인 필요**.
- Picker 대화상자는 `docs.google.com` iframe이다. ERP 화면에 CSP를 두면 `frame-src`·`script-src`에 구글 도메인을 열어야 한다. 지금 ERP 화면에는 전역 CSP가 없다.

### 4.7 `googleapis` 대신 `fetch`

| 선택 | 크기 | 판단 |
|---|---|---|
| `googleapis` 190.0.0 | 압축 해제 246MB, `google-auth-library` 11.3.4 포함 | 쓰지 않는다. esbuild로 한 파일에 묶는 구조와 맞지 않는다. |
| `@googleapis/drive` 27.1.0 | 2.5MB + `googleapis-common` + `google-auth-library` + gaxios | 필요 없다. |
| `fetch` (Node 24 내장) | 0 | **채택.** 부를 곳이 다섯 군데뿐이다. |

부를 엔드포인트:

- 인가: `https://accounts.google.com/o/oauth2/v2/auth`
- 토큰 교환·갱신: `POST https://oauth2.googleapis.com/token`
- 연결 해제: `POST https://oauth2.googleapis.com/revoke`
- 폴더 만들기: `POST https://www.googleapis.com/drive/v3/files` (`mimeType: application/vnd.google-apps.folder`)
- 파일 올리기: `POST https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink`. 본문은 `multipart/related`로 메타데이터 JSON과 PDF 바이트를 붙인다. 멀티파트 업로드는 5MB 이하용이다. 완료본은 그보다 훨씬 작다.

### 4.8 사용자(대표)가 할 일

1. 회사 구글 계정으로 [Google Cloud 콘솔](https://console.cloud.google.com/)에서 새 프로젝트를 만든다(예: `simda-erp`). 운영과 개발 프로젝트를 나누면 더 좋다(구글 권장).
2. API 및 서비스 › 라이브러리에서 **Google Drive API**와 **Google Picker API**를 켠다.
3. Google 인증 플랫폼 › 브랜딩: 앱 이름(예: 심다 ERP), 사용자 지원 이메일, 홈페이지 `https://simda.kr`, 개인정보처리방침 주소, 승인된 도메인 `simda.kr`, 개발자 연락처.
4. 대상(Audience): 사용자 유형 **외부**. 개발 중에는 테스트 사용자에 연결할 계정을 넣는다.
5. 데이터 액세스: 범위 `.../auth/drive.file`, `openid`, `.../auth/userinfo.email`을 추가한다. 다른 범위는 넣지 않는다.
6. 클라이언트: 유형 **웹 애플리케이션**. 승인된 리디렉션 URI에 운영 콜백(경로는 설계서, 예: `https://simda.kr/api/erp/drive/callback`)과 로컬 개발 콜백을 넣는다. 정확히 같은 문자열이어야 한다(`redirect_uri_mismatch`).
7. 사용자 인증 정보 › API 키를 만들고 4.6의 리퍼러 제한과 API 제한을 건다.
8. 대시보드에서 **프로젝트 번호**를 적어 둔다(Picker `setAppId`).
9. 시험이 끝나면 대상 화면에서 **앱 게시**(프로덕션). 이 뒤부터 7일 만료가 없다. 테스트 중 받은 토큰은 게시 뒤 다시 연결한다.
10. Vercel 환경 변수에 클라이언트 ID·시크릿, API 키, 프로젝트 번호, 토큰 암호화 키(32바이트)를 넣는다. 변수 이름은 설계서가 정한다.

연결할 계정이 Workspace 소속이면 그 조직 관리자가 서드파티 앱 접근을 막았을 수 있다. 붙일 계정 목록과 각 계정의 종류(개인 Gmail / Workspace)는 **확인 필요**다.

## 5. 메일 발송

### 5.1 지금 상태

- `server/email.ts`는 nodemailer SMTP다. 카페24 호스트면 TLS 1.0과 낮은 암호를 허용하는 예외가 있다. SMTP가 없으면 조용히 건너뛴다.
- 공개 DNS(2026-12-03, `dns.google`) 기준 simda.kr:
  - SPF: `v=spf1 include:spf.cafe24.com ~all`
  - DMARC: **기록 없음** (`_dmarc.simda.kr`)
  - MX: `spam.cafe24.com`
  - DKIM: 셀렉터를 몰라 조회하지 못했다. **확인 필요**: Gmail에서 받은 심다 메일의 ‘원본 보기’에서 SPF·DKIM·DMARC 결과를 본다.

### 5.2 nodemailer를 10.6.3으로 올린다

`npm audit` 기준 설치된 7.0.10은 다음 권고에 걸린다(전체 21건 중 일부).

| 권고 | 등급 | 고친 판 |
|---|---|---|
| 주소 파서 재귀 호출 DoS (GHSA-rcmh-qjqh-p98v) | high | 7.0.11 |
| 주소 목록 O(n²) DoS (GHSA-2x7j-588g-ccc2), 자유 문장 역추적 DoS (GHSA-v53p-9fqp-m79j) | high | 9.1.0, 10.0.6 |
| 메시지 `raw` 옵션으로 파일 읽기·SSRF (GHSA-p6gq-j5cr-w38f) | high | 9.0.1 |
| 주석·따옴표 안의 기호로 수신자가 바뀌는 문제 여러 건 (GHSA-cc9r-2j5m-2m83 등) | moderate | 9.1.0~10.1.4 |

2A는 직원이 입력한 고객 주소로 메일을 보낸다. 기존 상담 예약 확인 메일은 이미 방문자가 입력한 주소로 보낸다. 그래서 주소 파서 문제는 지금도 해당한다. 7→10 사이의 호환성 깨짐은 세 가지다. 8.0은 오류 코드 `NoAuth`를 `ENOAUTH`로 바꿨고, 9.0은 원격 첨부·OAuth2 요청의 TLS 인증서 검증을 기본으로 켰고, 10.0은 Node 20 이상을 요구한다. 이 저장소는 원격 첨부와 OAuth2를 쓰지 않고 함수는 Node 24다. `@types/nodemailer`는 8.0.2가 최신이다. 카페24용 `tls` 옵션(`minVersion: "TLSv1"`, 낮은 SECLEVEL)이 10에서도 그대로 먹는지는 **확인 필요**다. 올린 뒤 카페24로 한 통 보내 본다.

### 5.3 첨부 크기

- 서명 요청 메일에는 PDF를 붙이지 않고 링크만 넣는다. 링크와 첨부가 같이 있는 ‘서명 요청’ 메일은 피싱 모양과 같아 스팸 점수가 오른다. 고객이 링크에서 본 바로 그 파일을 열람 기록과 같이 남길 수도 있다.
- 완료 메일에는 완료본을 붙인다. 실험 크기 100KB 안팎에, base64로 약 1.33배가 된다. Gmail 수신 한도 25MB에 한참 못 미친다.
- 카페24 SMTP의 메일당 크기·하루 발송 한도는 공개 자료에서 찾지 못했다. **확인 필요**.

### 5.4 스팸 판정 (SPF·DKIM·DMARC)

Gmail 발신자 가이드라인은 모든 발신자에게 SPF **또는** DKIM을, 개인 Gmail로 하루 약 5,000통 이상 보내는 대량 발신자에게 SPF·DKIM·DMARC 셋 다를 요구한다. DMARC는 보이는 From 도메인이 SPF나 DKIM 도메인과 맞아야(정렬) 통과한다. 심다 발송량은 대량 기준에 한참 못 미친다. 하지만 서명 요청 메일은 고객에게 처음 가는 메일이고 링크가 들어 있다.

1. From은 `simda.kr` 주소로 한다. 지금 기본값은 `SMTP_FROM` 또는 `"심다" <SMTP_USER>`다. 담당자 답장은 `Reply-To`로 받는다.
2. 카페24가 simda.kr로 DKIM 서명을 하는지 확인하고, 안 하면 카페24 관리에서 켠다. **확인 필요**.
3. DNS(Vercel DNS)에 `_dmarc.simda.kr` TXT `v=DMARC1; p=none; rua=mailto:<받을 주소>`를 추가한다. 몇 주 보고서를 본 뒤 `quarantine`으로 올린다.
4. SPF의 `~all`은 그대로 둔다. 다른 발송 서비스를 붙이면 `include`를 더한다.
5. 네이버·다음 메일의 수신 기준은 공개 문서를 찾지 못했다. 위 셋을 맞추면 일반적으로 충분하다는 것이 업계 자료다. **확인 필요**: 네이버·다음 주소로 실제 시험 발송.

### 5.5 API 대안 (짧게)

| | 카페24 SMTP (현재) | Resend 같은 API |
|---|---|---|
| 비용 | 기존 호스팅에 포함 | Resend 무료 하루 100통·월 3,000통, 넘으면 유료 |
| 전송 | TLS 1.0 예외가 필요한 오래된 서버 | HTTPS API. 웹훅으로 전달·반송 확인 가능 |
| 준비 | 이미 됨 | 발송 도메인 DNS(SPF·DKIM) 추가, API 키, 코드 교체 |
| 첨부 한도 | 확인 필요 | 공식 문서에서 찾지 못함, 확인 필요 |

지금은 바꾸지 않는다. 카페24 TLS 문제로 발송이 막히거나 반송 확인이 꼭 필요해지면 그때 옮긴다. 옮길 때는 Vercel Marketplace 연동부터 본다.

## 6. 칸반 끌어 옮기기

### 6.1 추천: 의존성 없이, ‘단계 이동’ 선택이 기본

- **모든 카드에 ‘단계 이동’ 선택을 둔다.** 설치된 `@radix-ui/react-select`를 쓴다. 키보드·화면 낭독기·폰이 이걸로 옮긴다. WCAG 2.2 성공 기준 2.5.7(끌기 동작, AA)은 끌기로 하는 기능에 끌기 없는 단일 포인터 대안을 요구한다. 이 선택이 그 대안이다.
- **PC는 HTML 끌어 놓기**(`draggable`, `dragstart`/`dragover`/`drop`)를 쓴다. 단계 사이 이동만이면 30줄 안팎이다. 놓으면 같은 ‘단계 이동’ API를 부른다.
- 폰 360px에서는 단계 열이 가로로 넘친다. 끌면서 가로 스크롤까지 하기는 불편하다. 폰에서는 끌기를 기대하지 않고 선택으로 옮긴다. caniuse 기준 iOS 사파리 14 이상과 iOS 15 이상의 모든 브라우저가 HTML 끌어 놓기를 지원한다. 터치로 길게 눌러 끄는 실제 동작은 기기 시험이 필요하다. **확인 필요**(그래도 선택이 있으니 막히지 않는다).
- 단계 안의 순서는 정하지 않는다. 다음 할 일 날짜나 수정 시각으로 정렬한다. 순서를 사람이 정해야 할 때만 아래 라이브러리를 쓴다.

### 6.2 라이브러리가 필요해질 때

| 패키지 | 버전·상태 | 크기(최소화/gzip, react 제외) | 판단 |
|---|---|---|---|
| `@dnd-kit/core` + `@dnd-kit/sortable` | 6.3.1 / 10.0.0, 마지막 판 2024-12. React 16.8 이상 | 50KB / 17KB | 대안. 포인터·터치·키보드 센서와 화면 낭독기 안내가 들어 있다. 같은 열 안 순서 바꾸기가 필요하면 이걸 쓴다. |
| `@dnd-kit/react` | 0.5.3(2026-10-31), 1.0 전. React 18/19 | 104KB / 35KB | 보류. 판이 아직 0.x다. |

## 7. 구독 청구 자동 초안

### 7.1 크론에 붙이는 방식

- 지금 `vercel.json`의 `crons`는 `{ "path": "/api/erp/tax-invoices/sync", "schedule": "0 0 * * *" }` 하나다. Vercel 크론은 **항상 UTC**라 KST 09시다.
- 별도 항목을 추가한다. 예: `{ "path": "/api/erp/subscriptions/sync", "schedule": "0 0 * * *" }`(경로는 설계서). 세금계산서 발행 실패와 청구 초안 실패를 서로 묶지 않는다. 인증은 기존 `CRON_SECRET` Bearer 비교 함수를 같이 쓴다(`server/erp/routes.ts`). 프로젝트당 크론은 Hobby·Pro 모두 100개까지다.
- 요금제에 따라 정확도가 다르다. Hobby는 하루 한 번만 가능하고 **지정한 시(時) 안 아무 때**(09:00~09:59)에 돈다. Pro는 지정한 분에 돈다. 프로젝트 요금제는 **확인 필요**.
- 크론은 운영 배포에만 돈다. 3xx 리디렉션을 따라가지 않는다. `CRON_SECRET`을 바꾸면 다시 배포해야 반영된다.
- 이 프로젝트는 Build Output API(`.vercel/output/config.json`)로 배포한다. 그 형식에도 `crons` 칸이 있다. 지금은 `vercel.json`에만 적혀 있다. 기존 크론이 실제로 등록되어 있는지 대시보드 Settings › Cron Jobs에서 **확인 필요**. 안 보이면 빌드 스크립트가 쓰는 `config.json`에 `crons`를 넣는다.
- Vercel은 크론을 레거시로 두고 Schedules(베타, 모든 요금제)로 옮길 예정이라고 적었다. Schedules는 `Asia/Seoul` 같은 시간대와 실행 이력을 지원한다. 베타라 2A에서는 `crons`를 쓰고, 옮길 때 같은 경로를 그대로 쓴다.

### 7.2 중복 생성 방지

Vercel 문서는 크론이 **같은 실행을 두 번 부르거나 건너뛸 수 있다**고 적는다. 실행이 길어지면 다음 실행과 겹칠 수도 있다. 그래서 두 가지를 같이 둔다.

1. **멱등 키.** DB 고유 제약 `(contract_id, supply_month)`. 넣을 때 `ON CONFLICT DO NOTHING`. 설계 초안이 이미 이 키를 쓴다. 직원이 수동으로 다시 돌려도 같은 키다.
2. **잠금.** 실행 시작 때 `pg_try_advisory_xact_lock(<상수>)`로 동시 실행을 막는다. 못 잡으면 곧바로 끝낸다. Vercel 문서는 Redis 잠금을 예로 들지만 Postgres가 이미 있다. 1B 이관도 advisory lock을 쓴다.
3. **따라잡기.** “오늘 해당하는 달”만 보지 않는다. 계약마다 마지막으로 만든 공급월 다음 달부터 이번 달까지 빠진 달을 모두 만든다. 하루를 건너뛰어도 다음 실행이 채운다. 한 번에 만들 상한(예: 계약당 3개월)을 두고 넘으면 사람에게 넘긴다. 상한은 설계 결정이다.

### 7.3 날짜 규칙 (월말·윤년)

‘윤달’은 음력 개념이라 양력 청구에는 해당하지 않는다. 실제로 챙길 것은 **윤년의 2월 29일**과 **31일이 없는 달**이다.

- 기준은 민법 기간 계산이다. 제157조: 기간을 일·주·월·년으로 정하면 첫날을 넣지 않는다. 다만 오전 0시부터 시작하면 넣는다. 제160조: 월·년은 달력으로 계산한다. 월의 처음부터 세지 않으면 마지막 달의 그 기산일에 해당하는 날의 전날로 끝난다. 마지막 달에 그날이 없으면 **그 달 말일**로 끝난다.
- 예: 2027-01-31 시작 1개월 계약은 2027-02-28 종료다. 2028-01-31 시작이면 2028-02-29 종료다(2028년은 윤년).
- **기준일(anchor)을 저장하고 매번 기준일에서 계산한다.** 앞 달 결과에 한 달을 더하면 안 된다. 1/31 → 2/28 → 3/28로 밀린다. 매달 날짜 = `min(기준일, 그 달 말일)`. 기준일이 29·30·31일이면 2월에 줄어든다.
- 설계 초안은 공급월을 ‘해당 월 1일’로 잡아 청구 단위를 달력 월로 한다. 그러면 청구 생성 자체는 월말 문제가 없다. 위 규칙은 **계약 기간·갱신일·방문 주기**와 일부 월 계산에 쓴다.
- ‘오늘’은 서울 시각으로 구한다. Vercel 함수는 UTC로 돈다. 크론이 UTC 00:00(KST 09:00)에 돌면 날짜는 같지만, 수동 실행이나 Pro의 다른 시각 실행에서는 다를 수 있다. `Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' })`나 SQL `now() AT TIME ZONE 'Asia/Seoul'`로 날짜를 얻는다.
- 도구: Postgres `date + interval '1 month'`와 `date-fns` 3.6.0의 `addMonths`는 둘 다 말일로 줄여 준다. 기준일에서 `k`개월을 더하는 식으로 쓰면 위 규칙과 같다. 새 패키지는 필요 없다.

## 8. 공개 서명 페이지 보안

### 8.1 토큰

| 항목 | 추천 |
|---|---|
| 생성 | `crypto.randomBytes(32).toString('base64url')` → 43자, 256비트. OWASP 세션 관리 기준(최소 64비트 엔트로피)보다 넉넉하다. |
| 저장 | SHA-256 해시만 DB에 둔다(고유 색인). 조회는 해시 값으로 하므로 비교 시간 공격이 없다. 원문은 메일을 보낼 때 메모리에만 있다. |
| 전달 | `https://simda.kr/sign#<token>`. 프래그먼트는 HTTP 요청에 실리지 않는다. 서버 로그, Vercel 로그, `Referer`, 링크 미리보기 봇에 토큰이 가지 않는다. 페이지 스크립트가 읽어 POST로 교환한 뒤 `history.replaceState`로 주소에서 지운다(설계 초안과 같다). |
| 수명 | 설계 초안의 7일·유효일 중 이른 쪽. 재발송·새 판에서 이전 토큰 회수 |
| 일회성 | 토큰을 첫 열람에 소모하지 않는다. 메일 보안 스캐너가 먼저 열면 고객 링크가 죽는다(8.4). 대신 서명 완료 뒤에는 열람만, 만료 뒤에는 안내만 한다. |

### 8.2 속도 제한

- 서버 인스턴스가 여러 개라 메모리 카운터는 소용없다. 이 저장소의 `McpAccess.limit(kind, subject)`(`server/erp/mcp/access.ts`)처럼 DB에 창(window)별 카운터를 둔다. 429와 `Retry-After`는 기존 `tooMany()`를 쓴다.
- 키는 IP(`clientAddress`)와 토큰 해시 두 가지다. 없는 토큰을 많이 시도하는 IP를 막고, 한 토큰에 대한 반복 제출을 막는다. 숫자는 설계 초안(열람 분당 10회, 제출 분당 3회)대로 둔다.
- 없는·만료·회수 토큰은 같은 응답을 준다. 어느 쪽인지 알려 주지 않는다.

### 8.3 응답 헤더와 이 저장소의 함정

| 헤더 | 값 | 어디서 |
|---|---|---|
| `Cache-Control` | `no-store` | 셸 HTML(빌드 `config.json` 라우트 헤더)과 서명 API 전부 |
| `Referrer-Policy` | `no-referrer` | 같음 |
| `X-Robots-Tag` | `noindex, nofollow` | 같음. HTML에 `<meta name="robots" content="noindex">`도 둔다. |
| `X-Content-Type-Options` | `nosniff` | API·PDF 응답 |
| `Content-Security-Policy` | `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'` | 셸 HTML. 기존 `/erp/confirm/[^/]+` 라우트가 `config.json`에서 헤더를 주는 방식과 같다. |

함정 두 가지를 발견했다.

1. **채널톡.** `client/index.html`의 인라인 스크립트는 경로가 `/erp`로 시작할 때만 채널톡(ChannelIO)을 건너뛴다. `/sign`은 SPA 셸을 그대로 받으면 채널톡이 뜬다. 같은 페이지의 서드파티 스크립트는 `location.hash`를 읽을 수 있다. 정규식에 `/sign`을 더하거나, 서명 페이지를 `/erp/` 아래에 두거나, 위 CSP로 인라인 스크립트를 막는다. 셋 중 하나는 꼭 한다.
2. **외부 글꼴.** 셸 머리에 jsDelivr(Pretendard CSS)와 구글 폰트 링크가 있다. 위 CSP를 걸면 막혀서 시스템 글꼴로 보인다. 설계 초안도 서명 페이지에 외부 폰트를 싣지 않기로 했다. 막힌 채로 두거나, 서명 페이지만 별도 셸을 쓴다. 프래그먼트는 Referer에 실리지 않으므로 토큰이 새지는 않는다.

PDF 보기: iOS 사파리는 `Content-Type: application/pdf` 인라인을 보여 주지만, 안드로이드 크롬은 내려받는다. 설계 초안처럼 핵심 조건을 텍스트로 먼저 보여 주고 PDF는 ‘내려받기’로 둔다. `pdfjs-dist`(6.5.438)로 화면에 그리는 것은 무거워서 지금은 하지 않는다.

### 8.4 링크 미리보기 봇과 메일 스캐너

열람 기록을 GET으로 남기면 사람 대신 봇이 ‘열람’한 것으로 찍힌다.

- **메신저 미리보기.** 카카오톡 스크랩 서버는 User-Agent에 `kakaotalk-scrap`(`facebookexternalhit/1.1; kakaotalk-scrap/1.0; …`)을 달고, 카카오가 밝힌 IP 대역(`211.231.103.0/24`, `27.0.238.0/24`)에서 URL을 직접 열어 OG 태그를 읽는다. 슬랙(`Slackbot-LinkExpanding`)·페이스북·텔레그램 등도 비슷하다. 이들은 보통 스크립트를 실행하지 않는다.
- **메일 보안 스캐너.** Microsoft Defender Safe Links 같은 스캐너가 사용자보다 먼저 링크를 열고 페이지를 그려 일회용 링크를 소모했다는 보고가 여러 건 있다. 이 경우 스크립트까지 돌 수 있다.

대응:

1. GET·HEAD는 아무 상태도 바꾸지 않는다. 열람은 고객이 **‘내용 보기’ 버튼을 누를 때의 POST**로만 기록한다(설계 초안과 같다).
2. 토큰은 프래그먼트라 봇은 일반 셸만 본다. 셸의 OG 제목은 문서 제목이 아니라 일반 문구(예: “심다 전자 서명”)로 둔다. 지금 셸의 OG는 사이트 공통 문구다.
3. User-Agent 차단은 보조로만 쓴다. 문자열은 흉내 낼 수 있다. 기록에는 User-Agent를 그대로 남겨 나중에 봇 여부를 볼 수 있게 한다.
4. 토큰을 첫 열람에 소모하지 않는다(8.1).

## 9. 설계 초안(PHASE2A-DESIGN.md)과 대조

2026-12-03 기준 초안 109줄을 읽었다. 초안을 고치지 않고 여기에만 적는다.

| 초안 | 이 조사 | 제안 |
|---|---|---|
| 2장 “글꼴 파일·서식·직인은 서버에 버전 고정”, 10장 “PDF·한글 글꼴 조사 반영 예정” | pdfkit 0.21.0 + pdf-lib 1.17.1, Pretendard 1.3.9 TTF. pdf-lib에는 글꼴을 넣지 않는다. `doc.table()`은 쓰지 않는다. | 빌드 스크립트 세 군데 변경(1.4)을 설계에 넣는다. |
| 3장 `/sign#<token>`, 동일 출처 CSP | 같은 방향이다. 다만 SPA 셸에 채널톡 인라인 스크립트와 외부 글꼴이 있다. | 채널톡 제외 조건과 `config.json` 라우트 헤더를 설계에 명시한다(8.3). |
| 3장 표 “기존 Nodemailer SMTP를 이용” | 설치된 7.0.10에 high 권고 | 10.6.3 업그레이드를 2A 배포 단계 앞에 넣는다(5.2). |
| 4장 “서울 시각 매일 09시 작업” | Vercel 크론은 UTC, Hobby는 ±59분 | “09시대”로 적고, 날짜는 코드에서 서울 기준으로 구한다. advisory lock과 따라잡기를 넣는다(7.2). |
| 5장 “Google의 안정적인 계정 식별자를 보존”, 범위는 `drive.file` | `drive.file`만으로는 계정 식별자가 오지 않는다. | `openid email`을 함께 요청하고 `prompt=select_account consent`를 쓴다(4.2). |
| 5장 OAuth PKCE | 구글 웹 서버 흐름 문서에 PKCE가 없다. | 기밀 클라이언트에서 `code_verifier`를 받는지 시험 후 확정한다. |
| 3장 IP “배포 플랫폼이 확인한 값만” | 기존 `clientAddress`(`req.ip`)가 그 방식이다. | 그대로 재사용한다. |

## 10. 확인 필요 목록

1. 국가법령정보센터 원문 대조: 전자서명법 제2조·제3조, 전자문서법 제4조·제4조의2·제5조, 상법 제33조, 국세기본법 제85조의3, 민법 제157조·제160조.
2. 화면에 그린 서명 그림이 민사소송법 제358조의 추정을 받는지(법률 자문). 2A 계약서 문구에 “전자서명으로 체결한다”는 약정 조항을 넣을지.
3. 서명 기록 보관 기간 확정(대표). 추천은 계약 종료 회계연도 장부 폐쇄 후 10년. 미서명 견적의 보관 기간.
4. 모두싸인·글로싸인 감사 추적 인증서의 실제 항목(샘플 1부). 특히 문서 해시 포함 여부.
5. Vercel 콜드 스타트에서 pdfkit 번들 첫 PDF 생성 시간(운영 Node 24, `icn1`).
6. 긴 한글 상호(20자 이상)의 표 칸 줄바꿈 모양을 그림으로 확인.
7. 구글 동의 화면을 로고 없이 프로덕션 게시했을 때의 표시와 경고 여부.
8. PKCE(`code_verifier`)를 구글 웹 클라이언트 토큰 교환에서 받는지.
9. Picker로 고른 폴더에 `drive.file`로 새 파일을 만들 수 있는지 직접 시험.
10. 폰 브라우저(iOS 사파리, 안드로이드 크롬)에서 Picker가 열리는지.
11. 연결할 구글 계정 목록과 종류(개인 Gmail / Workspace). Workspace면 관리자 서드파티 앱 정책.
12. 카페24 SMTP의 DKIM 서명 여부, 메일당 크기·하루 발송 한도.
13. nodemailer 10.6.3에서 카페24 TLS 1.0 예외 옵션이 그대로 동작하는지(시험 발송 1통).
14. 네이버·다음 메일로 서명 요청 메일 시험 발송(스팸함 여부).
15. Vercel 프로젝트 요금제(Hobby/Pro)와, `vercel.json`의 기존 크론이 대시보드 Cron Jobs에 실제 등록되어 있는지.
16. iPhone에서 칸반 카드 HTML 끌어 놓기 실제 동작(선택으로 대신할 수 있으니 막히지는 않음).

## 11. 출처

확인한 날짜는 2026-12-03이다. 버전은 같은 날 `npm view` 기준이다.

PDF

- pdfkit: https://www.npmjs.com/package/pdfkit · 문서 https://pdfkit.org/
- pdf-lib 1.17.1(2022-05): https://www.npmjs.com/package/pdf-lib · @pdf-lib/fontkit: https://www.npmjs.com/package/@pdf-lib/fontkit
- @react-pdf/renderer: https://www.npmjs.com/package/@react-pdf/renderer
- @cantoo/pdf-lib: https://www.npmjs.com/package/@cantoo/pdf-lib
- subset-font: https://www.npmjs.com/package/subset-font
- unicode-properties(Node 진입점이 `data.trie`를 읽음): https://www.npmjs.com/package/unicode-properties
- Pretendard 저장소·라이선스: https://github.com/orioncactus/pretendard · https://github.com/orioncactus/pretendard/blob/main/LICENSE
- OFL FAQ(문서 안 부분 집합 내장): https://openfontlicense.org/ofl-faq/ · 예약 글꼴 이름: https://openfontlicense.org/ofl-reserved-font-names/
- Noto Sans KR: https://fonts.google.com/noto/specimen/Noto+Sans+KR
- Vercel 함수 한도(본문 4.5MB): https://vercel.com/docs/functions/limitations
- 실험: 저장소 밖 임시 폴더에서 pdfkit·pdf-lib·@react-pdf/renderer·esbuild 0.25로 생성하고 `pdffonts`·`pdftotext`·`pdftoppm`으로 검사

전자 서명 법·감사 추적

- 전자서명법: https://www.law.go.kr/법령/전자서명법 · 제3조 해설: https://korea.legal/wiki/%ec%a0%84%ec%9e%90%ec%84%9c%eb%aa%85%eb%b2%95-%ec%a0%9c3%ec%a1%b0/ · https://www.itwiki.kr/w/%EC%A0%84%EC%9E%90%EC%84%9C%EB%AA%85%EB%B2%95_%EC%A0%9C3%EC%A1%B0
- 2020 개정·시행: https://www.lawtimes.co.kr/news/articleView.html?idxno=161695 · https://zdnet.co.kr/view/?no=20200520173500
- 전자문서 및 전자거래 기본법: https://www.law.go.kr/법령/전자문서및전자거래기본법
- 상법 제33조: https://www.law.go.kr/법령/상법/제33조 · 국세기본법 제85조의3: https://www.law.go.kr/법령/국세기본법/제85조의3
- 민법 제157조·제160조·제162조: https://www.law.go.kr/법령/민법 · 민사소송법 제357조·제358조: https://www.law.go.kr/법령/민사소송법
- 모두싸인 감사 추적 인증서: https://docs.channel.io/modusign_faq/ko/articles/9650e038-감사-추적-인증서
- 글로싸인(감사추적인증서 교부): https://m.boannews.com/html/detail.html?idx=109408
- Odoo Sign 보안·인증(서명자 해시, 완료 증명서, 메일 링크·SMS): https://www.odoo.com/documentation/19.0/applications/productivity/sign/security_authentication.html
- Dropbox Sign 감사 추적(PDF 해시): https://help.dropbox.com/security/dropbox-sign-audit-trail-overview

손 서명·칸반·접근성

- signature_pad: https://github.com/szimek/signature_pad · https://www.npmjs.com/package/signature_pad
- WCAG 2.2 2.5.7 끌기 동작: https://www.w3.org/WAI/WCAG22/Understanding/dragging-movements.html
- WCAG 2.2 2.5.1 포인터 제스처: https://www.w3.org/WAI/WCAG22/Understanding/pointer-gestures.html
- MDN touch-action: https://developer.mozilla.org/en-US/docs/Web/CSS/touch-action
- caniuse 끌어 놓기: https://caniuse.com/dragndrop · https://caniuse.com/mdn-api_dragevent
- dnd-kit: https://docs.dndkit.com/ · https://www.npmjs.com/package/@dnd-kit/react

구글 드라이브

- OAuth 웹 서버 흐름: https://developers.google.com/identity/protocols/oauth2/web-server
- 갱신 토큰 만료 사유·100개 한도: https://developers.google.com/identity/protocols/oauth2#expiration
- Drive 범위(비민감·민감·제한): https://developers.google.com/workspace/drive/api/guides/api-specific-auth
- 앱 대상(외부·내부·개인, 테스트 7일): https://support.google.com/cloud/answer/15549945
- 검증 예외: https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification
- Picker 웹: https://developers.google.com/workspace/drive/picker/guides/web-picker
- 업로드: https://developers.google.com/workspace/drive/api/guides/manage-uploads
- OpenID Connect(ID 토큰): https://developers.google.com/identity/openid-connect/openid-connect
- 고른 폴더 접근 범위(커뮤니티 보고): https://groups.google.com/g/google-apps-script-community/c/_W-NKbttfbo

메일

- Gmail 발신자 가이드라인: https://support.google.com/mail/answer/81126 · FAQ: https://support.google.com/a/answer/14289100
- 네이버 클라우드의 Gmail 인증 안내: https://guide.ncloud-docs.com/docs/sens-troubleshoot-mail
- nodemailer 변경 기록: https://github.com/nodemailer/nodemailer/blob/master/CHANGELOG.md
- nodemailer 권고: https://github.com/advisories/GHSA-rcmh-qjqh-p98v · https://github.com/advisories/GHSA-2x7j-588g-ccc2 · https://github.com/advisories/GHSA-v53p-9fqp-m79j · https://github.com/advisories/GHSA-p6gq-j5cr-w38f · https://github.com/advisories/GHSA-cc9r-2j5m-2m83
- Resend 요금·한도: https://resend.com/docs/knowledge-base/what-is-resend-pricing · https://resend.com/docs/knowledge-base/resend-sending-limits
- simda.kr DNS: https://dns.google/resolve?name=simda.kr&type=TXT · https://dns.google/resolve?name=_dmarc.simda.kr&type=TXT

크론

- 크론 개요(UTC): https://vercel.com/docs/cron-jobs
- 관리(중복·누락 실행, 멱등, 잠금, 리디렉션, CRON_SECRET): https://vercel.com/docs/cron-jobs/manage-cron-jobs
- 요금제별 한도: https://vercel.com/docs/cron-jobs/usage-and-pricing
- Build Output `config.json`의 `crons`: https://vercel.com/docs/build-output-api/configuration
- Schedules(베타): https://vercel.com/docs/schedules

공개 페이지 보안

- OWASP 세션 관리: https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html
- X-Robots-Tag: https://developers.google.com/search/docs/crawling-indexing/robots-meta-tag
- Vercel 요청 헤더(X-Forwarded-For 덮어쓰기): https://vercel.com/docs/headers/request-headers
- 카카오톡 스크랩 User-Agent·IP: https://devtalk.kakao.com/t/scrap/33984
- Safe Links 동작: https://learn.microsoft.com/en-us/defender-office-365/safe-links-about · 일회용 링크 소모 보고: https://techcommunity.microsoft.com/t5/office-365/o365-url-scan-safe-links-impact-to-one-time-url/m-p/977132
- 이 저장소: `client/index.html`(채널톡 조건, 외부 글꼴), `script/vercel-build.mjs`(배너, 라우트 헤더), `server/erp/mcp/access.ts`(`limit`), `server/erp/mcp/transport.ts`(`clientAddress`, `tooMany`), `server/erp/routes.ts`(크론 인증), `server/email.ts`
