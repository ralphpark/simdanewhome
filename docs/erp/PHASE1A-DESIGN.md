# ERP 1A 설계 — 뼈대 · 거래처·현장 · 채널·결제 · 노션 이관

작성 2026-11-29. 기준: `PLAN-v2.md` 4장·5장·8장, `SLACK-BOT.md`. 사용자 결정(11-29): 1A 먼저, 아이디·비밀번호 로그인, 폰 우선(PC 지원), **Odoo 수준의 완성도**.

## 0. 품질 기준 — "Odoo 처럼"
기능 수가 아니라 **모든 메뉴가 같은 틀로 매끄럽게 동작**하는 것을 목표로 한다. 1A 에서 이 틀을 만들고 이후 메뉴는 틀에 얹는다.
1. **앱 첫 화면(런처)**: 앱 아이콘 격자. 1A 는 `거래처`, `채널·결제`, `설정`(대표만) 이 열리고, `청구·세금계산서`·`입금·은행`·`미수금`·`현장 방문`·`업무` 는 회색 "준비 중".
2. **목록 화면(공통 컴포넌트)**: 위에 검색창. 검색어·필터·묶기가 **칩(facet)** 으로 쌓이고 하나씩 지울 수 있다. 필터 메뉴(미리 정한 조건), 묶기 메뉴(상태·구분 등), 정렬. PC(≥1024px)는 표, 폰은 카드. 빈 상태 안내, 불러오는 중 스켈레톤, 오류 시 다시 시도 버튼. 행을 누르면 상세. 오른쪽 위 `새로 만들기`.
3. **상세 화면(공통 컴포넌트)**: 맨 위 경로(앱 › 목록 › 이 항목), 이전·다음 항목 이동, 제목, **상태 막대**(예: 진행중 › 일시중지 › 종료, 눌러서 바꿈), **연결 버튼**(예: `현장 2`, `청구 —` 준비 중) 과 묶음별 칸. **보기 → 편집** 전환, 저장·취소, 고친 채로 나가려 하면 확인. 입력 검사 메시지는 칸 바로 아래. `보관`(삭제 대신, 되살리기 가능).
4. **활동 기록(채터)**: 모든 상세 화면 아래(PC 넓은 화면은 오른쪽)에 시간순 기록. 만듦·고침(칸별 "월 관리비 300,000 → 350,000")·보관·메모·가져오기. 메모를 바로 남길 수 있다. 계획서의 감사 기록 요구를 이것으로 채운다.
5. 공통: 한국어, 숫자는 `1,234,567원`, 날짜 `2026-11-29`, 키보드로 모두 조작 가능, 터치 대상 44px 이상, 기존 shadcn 컴포넌트·tailwind 사용, 사이트(심다 홈페이지) 레이아웃과 분리된 ERP 전용 레이아웃, ERP 코드는 지연 로딩(공개 홈페이지 번들에 안 섞이게).

## 1. 데이터 (수파베이스 simda, Drizzle)
새 파일 `shared/erp-schema.ts`(표) 와 `shared/erp-options.ts`(선택지 상수·한국어 라벨). `drizzle.config.ts` 의 schema 를 두 파일 배열로. 선택지는 Postgres enum 대신 text + 앱 검사(zod)로 둔다(선택지 추가가 쉬움). 모든 표 `id uuid default gen_random_uuid()`, `created_at`, `updated_at`(timestamptz), 보관은 `archived_at` null 여부.

### erp_staff (직원·로그인)
`login`(아이디, 소문자·숫자·`._-` 3~30자, unique), `name`, `role`(`owner` 대표 | `member` 직원), `password_hash`(scrypt), `active`, `failed_logins`, `locked_until`, `last_login_at`.

### erp_activity (활동 기록 = 감사 로그 + 메모)
`entity`(`client`|`site`|`channel`|`staff`|`auth`), `entity_id`(uuid, 로그인은 staff id), `action`(`create`|`update`|`archive`|`restore`|`note`|`import`|`login`|`login_failed`|`password`), `staff_id`(null 이면 시스템), `changes jsonb`(`{칸: [이전, 이후]}`), `note text`, `ip`(로그인 계열만), `created_at`. 색인 `(entity, entity_id, created_at desc)`. 1년 이상 보관(지우는 기능 없음).

### erp_clients (거래처) — 노션 「거래처」 칸 그대로
| 칸 | 노션 | 비고 |
|---|---|---|
| `name` 필수 | 거래처명 | |
| `status` | 상태 | 진행중·일시중지·종료, 기본 진행중 |
| `categories text[]` | 구분 | 정기관리·정원·실내 큐레이션·교육·납품·기타 |
| `billing_method` | 청구 방식 | 월 정액·건별·혼합 |
| `monthly_fee integer` | 월 관리비 | 원 단위 정수, 0 이상 |
| `payer_names` | 입금자명 | 쉼표 구분(통장 표기) |
| `legal_name`, `business_number`, `representative`, `business_type`, `business_item`, `invoice_email`, `email` | 상호(법인명)·사업자번호·대표자명·업태·종목·계산서 이메일·이메일 | 사업자번호는 숫자 10자리로 저장, 표시는 `000-00-00000`, 체크섬 검사 |
| `contact_person`, `phone` | 고객 담당자·연락처 | |
| `owner_staff_id` | 우리 담당 | erp_staff 참조, null 허용 |
| `address`, `memo` | 주소·메모 | |
| `source_id` unique | — | 노션 페이지 ID(재이관 시 중복 방지) |

### erp_sites (현장) — 거래처 1 : 현장 N
`client_id`(필수), `name`(예: "본점 3층", 기본 "본 현장"), `address`, `visit_cycle`(주 1회·월 2회·월 1회·비정기), `pre_contact`(사전 연락), `access_notes`(주차·출입 요령), `care_notes`(관리 유의사항), `contact_person`, `phone`, `source_id`. 노션은 이 칸들이 거래처에 붙어 있으므로 이관 때 거래처마다 현장 1곳을 만든다.

### erp_channels (채널·결제) — 노션 「채널·결제」 칸 그대로
`site`(사이트, 필수), `url`(주소), `purpose`(쇼핑몰·공식 홈페이지·판매 플랫폼·운세 서비스), `platform`(카페24·자체 운영(Vercel·Supabase)·기타), `pg`(토스페이먼츠·페이플·나이스페이·결제 없음), `payment_methods`, `fee`, `settlement_cycle`, `settlement_bank`(국민은행·농협은행·없음), `settlement_account_alias`(별칭만), `refund_method`, `pg_support`(결제사 고객센터), `pg_admin_url`, `site_admin_url`, `owner_staff_id`, `memo`, `source_id`.
- **계좌번호 금지**: `settlement_account_alias` 와 모든 메모 칸에 숫자(하이픈·공백 무시)가 10자리 이상 이어지면 저장 거부 + 안내("계좌번호는 적지 않습니다. 별칭만 적어 주세요").
- 로그인 아이디·비밀번호 칸은 만들지 않는다.

## 2. 로그인·권한 (`server/erp/auth.ts`)
- 기존 `express-session`(Postgres `sessions` 표)을 그대로 쓰고, 세션에 `erpStaffId` 만 둔다. 기존 홈페이지 관리자 로그인(`isAdmin`)과 별개.
- 비밀번호: `node:crypto` scrypt(salt 16바이트, 결과 64바이트) + `timingSafeEqual`. 10자 이상.
- 5번 틀리면 15분 잠금(`locked_until`). 로그인 성공·실패를 `erp_activity` 에 ip 와 함께 남긴다. 성공 시 `session.regenerate`.
- `requireErp`(매 요청 erp_staff 를 읽어 active 확인), `requireOwner`(대표만: 직원 관리).
- 상태를 바꾸는 요청(POST/PATCH/DELETE)은 `Content-Type: application/json` 이 아니면 거절(교차 사이트 폼 위조 방지).
- 첫 대표 계정은 `script/erp-create-staff.ts` 로 만든다. **사용자가 직접 터미널에서 실행**하고 비밀번호를 숨김 입력한다(`npx tsx --env-file=.env script/erp-create-staff.ts`). 이후 직원 추가·비밀번호 초기화는 설정 화면에서 대표가 한다(임시 비밀번호는 한 번만 표시).
- 내 비밀번호 바꾸기: 현재 비밀번호 확인 후 변경.

## 3. API (`/api/erp/*`, zod 검사, 모두 requireErp)
- `POST /login`, `POST /logout`, `GET /me`, `POST /me/password`
- 거래처: `GET /clients`(q·status·category·archived·group·sort, q 는 이름·상호·사업자번호·입금자명·담당자 검색), `GET /clients/:id`(현장 목록·건수 포함), `POST /clients`, `PATCH /clients/:id`(바뀐 칸만 활동 기록), `POST /clients/:id/archive`, `POST /clients/:id/restore`
- 현장: `POST /sites`, `PATCH /sites/:id`, `POST /sites/:id/archive|restore` (현장 상세는 거래처 상세 안의 연결 목록 + 현장 상세 화면)
- 채널: `GET /channels`, `GET /channels/:id`, `POST`, `PATCH`, archive/restore
- 활동: `GET /activity?entity=&id=`, `POST /activity/note`
- 직원(대표만): `GET /staff`, `POST /staff`(임시 비밀번호 반환), `PATCH /staff/:id`(이름·역할·active), `POST /staff/:id/reset-password`
- **봇 읽기 전용**: `GET /api/erp/bot/clients?q=`, `GET /api/erp/bot/channels` — 세션 대신 `Authorization: Bearer ERP_BOT_TOKEN`(timingSafeEqual). 보관된 것 제외, 필요한 칸만.
- 서버 저장소는 기존 `server/storage.ts` 방식(인터페이스 + Drizzle 구현)을 따르되 ERP 는 `server/erp/store.ts` 로 분리.

## 4. 화면 (`client/src/erp/*`, 경로 `/erp`)
- `App.tsx` 에 `/erp` 로 시작하면 ERP 전용 레이아웃을 지연 로딩. 로그인 안 했으면 `/erp/login` 으로.
- `/erp` 런처, `/erp/clients`(목록), `/erp/clients/new`, `/erp/clients/:id`(상세: 상태 막대, 연결 버튼 `현장 n`, 묶음 「기본」「계약·청구」「세금계산서 정보」「메모」, 현장 목록 카드 + 현장 추가, 채터), `/erp/sites/:id`(현장 상세: 「현장 갈 때」 묶음 = 사전 연락·주차·출입·관리 유의사항·담당·연락처·방문 주기, 채터), `/erp/channels`, `/erp/channels/:id`(결제사·정산·환불·관리자 링크는 새 창), `/erp/settings/staff`(대표만), `/erp/me`(비밀번호 변경).
- 공통 컴포넌트: `ErpShell`(위 막대: 앱 이름·메뉴·사용자), `ErpList`, `ErpForm`(필드 정의 배열로 보기/편집 렌더), `StatusBar`, `SmartButton`, `Chatter`, `FacetSearch`. 새 메뉴는 필드 정의만 쓰면 되게.
- 데이터는 react-query, 저장 후 해당 목록·상세·활동 무효화.

## 5. 노션 이관 (`script/notion-import.ts`)
- `createNotionRequest` 재사용. 「거래처」 → erp_clients + 거래처당 erp_sites 1곳, 「채널·결제」 → erp_channels. `source_id` 로 upsert(다시 돌려도 중복 없음), 각 건 `erp_activity`(action `import`).
- `--dry-run` 이면 쓰지 않고 새로 만들/고칠 건수와 문제(사업자번호 형식 오류, 계좌번호처럼 보이는 값 등)만 출력.
- 노션 '우리 담당'·'담당'(사람)은 직원 표와 아직 연결하지 않는다(빈 값).
- 실행은 Claude 가 DB 반영 후 한 번. 결과는 대표가 화면에서 확인.

## 6. 슬랙 봇 연결 (웹 데이터를 읽게)
- `server/slack/erp-tools.ts`: `find_customers` 를 노션 대신 `GET {ERP_BASE_URL}/api/erp/bot/clients` 로, 새 도구 `find_channels` 추가. `find_bills` 는 1B 까지 노션 유지.
- 봇 환경 변수 `ERP_BASE_URL`(기본 `https://simda.kr`), `ERP_BOT_TOKEN`. 시스템 프롬프트의 채널 고정 정보는 "find_channels 로 확인" 으로 바꾼다(고정 문장은 계좌번호 금지만 유지).

## 7. 테스트·완료 조건
- 단위(node:test): 비밀번호 해시·검증·잠금, 계좌번호 검출, 사업자번호 체크섬, 활동 기록 diff, 목록 쿼리 조건 조립, API 라우트(가짜 저장소로 권한 401/403·검사 400·정상 200), 봇 토큰 검사, 노션 → ERP 변환.
- `npx tsc --noEmit` 0, 기존 테스트 유지, `npx vite build` 성공(ERP 가 별도 청크로 나뉘는지 확인).
- DB 반영(`drizzle-kit push`)·배포·실데이터 이관은 Claude 가 사용자 확인 후 한다.

## 8. 1A 에서 하지 않는 것
청구·세금계산서(1B), 입금·은행·미수·예치금(1C), 견적·계약·방문 일정, 파일 첨부, 알림, 칸반 보기(1B 의 청구 흐름에서 도입), 직원 개인정보.

## 9. DB 반영 규칙 (11-29 확인)
- 서버는 `simda_app` 역할로 접속하고, public 표의 주인도 모두 `simda_app` 이다. anon·authenticated 에는 표 권한이 없다.
- **`drizzle-kit push` 와 수파베이스 관리 도구(`apply_migration`)로 표를 만들지 않는다.** push 는 기존 표의 RLS 를 끄는 SQL 을 만들 수 있고, 관리 도구는 `postgres` 주인으로 만들어 anon 에 전체 권한이 붙고 서버(`simda_app`)는 못 쓰게 된다.
- 방법: `npx drizzle-kit export --dialect postgresql --schema shared/erp-schema.ts` 로 SQL 을 뽑아 검토하고, `.env` 의 `DATABASE_URL`(simda_app)로 트랜잭션 안에서 실행한다. 바뀐 부분만 적용할 때는 ALTER 문을 직접 쓴다.
- 반영 후 확인: 표 주인 `simda_app`, RLS 켜짐, anon·authenticated 권한 0.
