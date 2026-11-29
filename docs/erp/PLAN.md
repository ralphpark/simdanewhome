# 심다 ERP 1차 설계

작성 2026-11-24. 근거: 노션 '심고,심다 워크스페이스' 조사(노션은 2026-01 이후 미사용, 현재 별도 관리 도구 없음).

## 사용자와 환경
- 직원 2~5명, 주로 **현장에서 폰**으로 쓴다. 모바일 우선, 데스크톱도 깨지지 않게.
- 홈페이지와 같은 앱·같은 DB(Supabase Postgres)·같은 배포. 경로는 `/erp` 아래. (나중에 `erp.simda.kr` 를 같은 배포에 붙인다.)
- 홍보 사이트(SiteLayout)와 관리자(/admin)와는 화면을 분리한다. ERP 전용 레이아웃.

## 범위 (1차)
1. 직원 로그인
2. 거래처(현장) 관리
3. 정기관리 방문 일정·기록 (사진 포함)
4. 견적 → 계약 → 청구(계산서 발행·입금) + 미수금

나중: 매입·재고, 프로젝트·할 일, 홈페이지 문의 연동, 세금계산서 자동 발행.

## 1. 직원 로그인
- `staff` 테이블: id, name, email(unique, 소문자), password_hash(node:crypto scrypt + salt, 새 패키지 금지), role(`owner`|`staff`), active, created_at.
- 기존 express-session(PG 저장) 재사용. 세션에 `staffId`. 기존 `isAdmin` 로그인과 별개.
- `POST /api/erp/login`, `POST /api/erp/logout`, `GET /api/erp/me`. 미들웨어 `requireStaff`, `requireOwner`.
- 직원 추가·비활성화·비밀번호 재설정은 owner 만. 첫 owner 는 스크립트(`script/create-staff.ts`)로 만든다.
- 비활성 직원은 즉시 401.

## 2. 거래처 `erp_clients`
- name(표시명, unique), legal_name(상호·사업자명), biz_no(사업자번호, 선택), contact_name, contact_phone, contact_email,
  address, access_note(주차·출입·사전 연락 규칙), billing_type(`monthly`|`per_visit`|`mixed`),
  monthly_fee(원, 정수, nullable), visit_interval_days(nullable, 예 7·14·30), default_staff_id(nullable),
  status(`active`|`paused`|`ended`), memo, created_at, updated_at.
- 목록: 검색, 상태 필터, 다음 방문일 표시. 상세: 기본정보 / 방문 기록 / 계약 / 청구 탭.

## 3. 방문 `erp_visits`
- client_id, scheduled_date(date), staff_id(nullable), type(`care` 정기관리 | `delivery` 입고 | `replace` 교체 | `pickup` 회수 | `repot` 분갈이 | `planting` 식재 | `etc`),
  status(`scheduled`|`done`|`skipped`), done_at, note, billable(boolean, 건별 청구 대상인지), amount(원, nullable), created_by, created_at, updated_at.
- 사진 `erp_visit_photos`: visit_id, url, created_at. 업로드는 기존 사이트 사진과 같은 Vercel Blob 클라이언트 업로드 방식(`server/site-image-routes.ts` 참고), 경로 `erp/visits/<visitId>/...`, 이미지 형식·크기 제한 동일. 폰 카메라 바로 열기(`accept="image/*" capture`).
- 첫 화면 **오늘**: 오늘·밀린(지난 날짜인데 scheduled) 방문, 내 담당 먼저. 한 손으로 누를 수 있는 큰 버튼: 완료, 사진 추가, 메모.
- 완료 처리 시 거래처에 visit_interval_days 가 있으면 다음 방문(scheduled_date + interval)을 자동 생성(이미 그 이후 예정 방문이 있으면 만들지 않음).
- 주간 보기: 이번 주·다음 주 날짜별 목록.

## 4. 돈 흐름
- 견적 `erp_quotes`: client_id, title, issued_on, status(`draft`|`sent`|`accepted`|`rejected`), items(jsonb: [{name, qty, unit_price}]), vat_included(boolean), memo. 합계·부가세는 서버에서 계산해 저장(supply_amount, vat_amount, total_amount).
- 계약 `erp_contracts`: client_id, quote_id(nullable), title, kind(`monthly`|`one_off`), start_on, end_on(nullable), monthly_amount(nullable), total_amount(nullable), status(`active`|`ended`), memo.
- 청구 `erp_invoices`: client_id, contract_id(nullable), period(YYYY-MM, nullable), title, supply_amount, vat_amount, total_amount, issued_on, due_on, tax_invoice_issued(boolean), tax_invoice_on(date nullable), paid_amount(default 0), paid_on(nullable), status는 저장하지 않고 계산(미발행/발행·미입금/부분입금/입금완료/연체).
- **월 청구 만들기**: 선택한 달에 active 인 monthly 계약마다 청구서 초안 생성(같은 계약·같은 period 중복 금지 — DB unique). 건별(billable) 방문 중 청구 안 된 것은 거래처별로 묶어 청구서에 포함할 수 있게(`erp_invoice_visits` 연결 또는 invoice_id 컬럼).
- **미수금** 화면: 입금 안 된 청구서, 연체(due_on 지남) 먼저, 거래처별 합계.
- 돈 관련 화면은 owner 만 보기(직원은 방문만). 

## 5. 채널·결제 정보 (대표 요청)
세 사이트의 결제사가 달라 헷갈린다. 한 화면에서 "어디서 결제됐고 어디서 확인·환불하나"를 바로 알게 한다.
- `erp_channels`: name(예 simgo.kr), purpose(쇼핑몰/공식 홈페이지/판매 플랫폼), url, platform(카페24 등), admin_url,
  pg_name(결제사, 없으면 null = '결제 없음'), pg_admin_url, payment_methods(text), fee_note(수수료), settlement_note(정산 주기),
  settlement_account_label(계좌 별칭만 — 계좌번호 금지), refund_note(환불 위치·방법), support_contact(결제사 고객센터), owner_staff_id, memo, sort_order, updated_at.
- 화면: 세 사이트를 카드로 나란히(폰에선 세로). 결제사 이름을 크게, 결제 없음은 회색으로 분명히. 각 링크는 새 창. 보기는 직원 모두, 편집은 owner 만. 하단 탭 '더보기' 안이 아니라 눈에 띄게(더보기 첫 항목 또는 오늘 화면 상단 바로가기).
- 로그인 아이디·비밀번호 칸은 만들지 않는다.
- 초기 데이터: simgo.kr(쇼핑몰, 카페24, 토스페이먼츠), simda.kr(공식 홈페이지, Vercel 자체 운영, 결제 없음), simda.me(판매 플랫폼, 페이플). 나머지 칸은 비워 두고 대표가 채운다.

## 금액 규칙
- 모든 금액은 원 단위 정수. 부가세 10%, 원 단위 반올림. 계산은 공용 함수 하나(`shared/erp-money.ts`)로, 그 함수에 assert 기반 자가검증 하나.

## 데이터 이전
- 노션 '식물관리관련' 페이지의 거래처 10~15곳(이름, 주소, 방문 주기, 주차·출입 요령)만 Claude 가 직접 넣는다. 방문 기록은 옮기지 않는다.

## 보안
- 모든 `/api/erp/*` 는 requireStaff, 돈 관련·직원 관리는 requireOwner. 입력은 zod 로 검증. 남의 사진 경로 조작 막기(서버가 blob 경로 접두사 확인).
- 개인 연락처가 들어가므로 공개 API 에 절대 노출하지 않는다.

## 완료 조건
- `npx tsc --noEmit` 0, `npm run build` 성공, erp-money 자가검증 통과.
- 390px 폭에서 오늘 화면·방문 완료·사진 추가·거래처 상세가 가로 스크롤 없이 동작.
