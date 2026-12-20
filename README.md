# 공공조달 AI 입찰 플랫폼 — 로컬 검증 MVP

이 공개본의 서버 경로와 계정은 예시입니다. 배포 스크립트는 대상 환경 및 파일 체크섬을 검토하기 전에는 실행하지 마세요. 내부 운영 자료와 실행 기록은 포함하지 않습니다.

나라장터 입찰공고·낙찰·계약 기반 제품을 검증하기 위한 로컬 MVP다. `SYNTHETIC`은 명시적으로 선택하는 데모 모드이며, 기본 CLI 모드는 `LIVE`다.

## 실행

요구 환경은 Node.js 22 이상이다. PostgreSQL 저장소를 사용할 때는 `pg` 의존성을 설치한다.

```bash
npm ci --ignore-scripts --no-audit --no-fund
node src/server.mjs
```

기본 `LIVE` 모드는 `DATABASE_URL`이 없으면 명시적 로컬 LIVE JSON 상태를 사용하고, 설정되어 있으면 PostgreSQL 읽기 저장소를 사용한다. `DATA_MODE=SYNTHETIC node src/server.mjs`는 데모 모드다. 서버 시작은 migration 또는 import를 자동 실행하지 않는다. 상태·관심·메모는 Git에서 제외된 `.runtime`에 저장된다.

## SESSION 인증 경계

SESSION CLI 시작은 현재 코드와 DB 마이그레이션 이력이 일치해야 진행한다. 누락은 `SESSION_SCHEMA_PENDING`, 체크섬/알 수 없는 이력은 `SESSION_SCHEMA_DRIFT`, 조회 실패는 `SESSION_DB_UNAVAILABLE`로 중단한다. 이 검사는 DB를 자동 수정하지 않으며, 계정·실제 테이블 무결성·운영 준비를 승인하는 검사가 아니다.

DB 연결 후 변경 없이 마이그레이션 이력을 검사하려면 `node --env-file=.env.local scripts/database-status.mjs`를 실행한다. `CURRENT`는 코드의 마이그레이션 이름·체크섬과 이력이 일치한다는 뜻일 뿐, 실제 테이블 무결성·회원 준비·운영 가능성을 보장하지 않는다. `PENDING`/`DRIFT`는 종료 코드 1이며 자동 migration/import/계정 생성은 하지 않는다. DB 설정 누락은 종료 코드 2다. 공유 QA DB를 운영 DB로 대신 지정하지 않는다.

`AUTH_MODE=SESSION`은 실제 회원·조직·MFA 준비가 완료되기 전에는 활성화하지 않는다. 이 모드는 `DATABASE_URL`, `SESSION_AUTH_SECRET`, `SESSION_ORGANIZATION_ID`, `SESSION_BASE_URL`을 모두 요구하며, HTTPS origin만 허용한다. 개발 localhost HTTP는 `SESSION_ALLOW_INSECURE_LOCALHOST=true`를 명시한 경우에만 가능하다. 2026-09-10 코드 확인 기준 SESSION에는 PostgreSQL 대시보드·검색·공고·회사 프로필·역할별 업무 경로가 연결되어 있다. 연결 구현과 실제 사용자 계정의 운영 준비·배포·UAT는 별도 판정한다.

## 확인 가능한 기능

- 오늘 신규·마감 임박·미결정·관심/참여·제외 대시보드
- 키워드·업무·지역·상태·관심·금액·마감 필터와 정렬
- 공고 상세, 관심공고, 상태 전이, 메모
- `SYNTHETIC` 모드의 근거·가중치·버전이 있는 결정론적 추천 점수
- `LIVE` 모드의 평가 대기 상태와 원천별 provenance
- citation 또는 명시적 `UNKNOWN`을 반환하는 로컬 AI 분석 초안
- 합성 provenance와 same-origin 전용 화면

## 검증

```bash
LIVE_WORKSPACE_PROBE_PG_TEST=1 node --test tests/live-workspace-probe.test.mjs tests/qa-workspace-guard.test.mjs tests/workspace-dashboard-ui.test.mjs
```



위 명시 테스트는 `/tmp/bidwise-pg-live03-socket:55437/bidwise_product01_test`를 소유 DB 생성·삭제용 anchor로만 사용하고, 무작위 이름의 새 QA DB에만 migration/수집을 수행한다. `LIVE_WORKSPACE_PROBE_PG_TEST=1`이 없으면 PG 검증은 skip이며 PASS 증거가 아니다. 일부 레거시 PG 테스트는 고정 DB 스키마를 재설정하므로 공유 환경에서 `npm test` 또는 전체 test glob을 무검토 실행하지 않는다.

실제 키 검증 도구는 `scripts/probe-live-workspace.mjs`다. `.runtime` 아래의 권한 600인 기존 비식별 수집 표본을 seed로 요구하며 키는 서버 환경변수로만 받는다. 다음은 현재 작업 환경의 예시이며 API 요청을 최대 17회 소비한다. 결과 파일이 존재하면 새 실행 전에 중단한다.

```bash
LIVE_WORKSPACE_PROBE=1 node --env-file=.env.local scripts/probe-live-workspace.mjs .runtime/qa/c3ba4-live-sample/pages.json artifacts/live-workspace-new-run.json
```

릴리스 보고서는 `.artifacts/release/latest.json`에 생성되며 로컬 MVP, 라이브 API, 보안, 운영, 배포, UAT를 독립 판정한다.

## 현재 완료 경계

- 로컬 LIVE bootstrap, PostgreSQL 읽기, HTTP 연결: bounded 검증됨
- 스케줄러·증분 DB 쓰기·workflow DB·SESSION 경로는 후속 구현이 존재한다. 이전 LIVE-03A의 미구현 목록을 현재 상태로 사용하지 않는다.


- 미완료: 전체 업무 종단·담당자 이름 표시·결과 계약 확정 연결, 실제 AI 승인·의미 평가, 운영 배포·복원·UAT. 세부 상태는 누적 workspace 계획을 따른다.
- 기능 전체 완료 또는 운영 준비 완료를 의미하지 않는다.


