# 심다 ERP 디자인 시안 (승인 2026-11-29)

클로드 디자인 캔버스: https://claude.ai/artifact/UnaoRRzSD2N8gCQg8gKrQU
이 폴더는 그 캔버스의 원본(.dc.html)을 그대로 복사한 것이다. 구현 기준으로 쓴다.

| 파일 | 화면 |
|---|---|
| Main.dc.html | 앱 런처 (PC) |
| List-Desktop.dc.html | 거래처 목록 (PC) |
| Form-Desktop.dc.html | 거래처 상세 + 활동 기록 (PC) |
| Kanban-Desktop.dc.html | 고객관리 칸반 (2A 미리보기) |
| Icons.dc.html | 앱 아이콘 16종 규칙 |
| AppIcon.dc.html | 앱 아이콘 부품(색·글리프 데이터의 원본) |
| Mobile-Launcher / Mobile-List / Mobile-Form .dc.html | 폰 화면 |

`.dc.html` 의 `{{ }}`, `<sc-for>`, `<sc-if>`, `<dc-import>` 는 디자인 도구 문법이다. 구조·간격·색·글자 크기만 가져오고 문법은 React 로 옮긴다.
디자인 시스템: 심다 simda(https://claude.ai/artifact/Ci7QJ41L4hxVEWqhML2vCQ) 토큰을 따른다.
