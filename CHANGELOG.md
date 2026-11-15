# Changelog

<!-- LAST-RECORDED-COMMIT: 835ef71 -->

이 프로젝트의 모든 주요 변경을 기록한다. 형식은 [Keep a Changelog](https://keepachangelog.com/ko/1.1.0/), 버전은 [Semantic Versioning](https://semver.org/lang/ko/)을 따른다. 기록 절차와 버전 규칙은 [AGENTS.md](AGENTS.md), 배포 식별자와 롤백 대상은 별도 비공개 운영 기록에서 관리한다.

항목 형식: `- [태스크ID] 설명 — 커밋 \`해시\` · 작성: 도구/담당 · 날짜`

## [Unreleased]

### Security
- [T-261102-01] 모든 `/api/*`에 기본 인증·관리자 사전 검사, 공유 DB 계정/세션/IP 수집 제한, 반복 탐색 감사·재로그인·일시 차단 추가. 설정 오류 노출·Node 프록시의 Cloudflare IP 위조 신뢰 제거, 공개 빌드 비밀/백업 검사와 Cloud Armor preview 정책·운영 절차 추가 — 커밋 `d17492a` · 작성: Codex · 2026-11-02
  - 검증: 웹 타입/린트, 일반 파일 8/8·편집기 파일 5/5, 서버 타입/빌드·파일 12/12 통과(최종 실패·건너뜀 0). 추가 보안 상세 5/5, 운영 빌드·공개 파일 67개·민감 경로 7개 404 확인. 최초 실패와 재실행 내역은 보강 기록 6절 참조.

### 인수인계
- ✅ 2026-10-11 완료 — `$TBM_APP_DOMAIN` 개통: 후이즈 DNS A 레코드 추가(사용자) → 인증서 ACTIVE → API·메일 워커 `APP_ORIGIN` 전환. 절차: `docs/DOMAIN_MOVE.md` 1단계.
- ✅ 2026-10-11 21:34~21:37 완료 — `$TBM_ROOT_DOMAIN` 랜딩 공개 시: 로드밸런서 분리, `$TBM_ROOT_DOMAIN/sw.js` → 해제 스크립트, API 허용 목록에서 `https://$TBM_ROOT_DOMAIN` 제거(보안). 같은 문서 2단계.
- ✅ 2026-10-23 완료 — [T-261023-01] 서명 메일 즉시 발송 운영 적용(1.2.0). API 서비스 계정 트리거 검증 완료(임시 Job으로 배포 코드 실행 → 실행 2초 뒤 시작·성공, 임시 Job 삭제). 실제 요청 때는 Execution의 `run.googleapis.com/creator`가 API 서비스 계정인지, API 로그에 `signature_dispatch_trigger_failed`가 없는지 보면 된다.
- ⏳ 2단계 출시 플래그 `COLLAPSE_LOCAL_REVISIONS`, `FOLLOW_UP_RECORDS`(`lib/vault/repository.ts`) 켜기. 조건: 1.0.0이 사용 중인 가장 오래된 버전이자 롤백 대상이 된 뒤. 켤 때 기존 `localOnly` 표식을 첫 실행에 한 번 지우거나 새 표식 키로 바꿔야 한다(코드 주석 참조).
- ⏳ 1.0.0 운영 실사용 확인: 로그인 후 편집·동기화, 서명 메일 발송, 대면 서명 제출, 직원 일괄 등록. 배포 때 운영 자료로는 시험하지 않았다.

### Added
- [T-261115-01] 이전 참석자 빠른 추가: TBM 참석자 입력란 아래에 다른 일지에 입력했던 참석자명을 최근 순 버튼으로 표시하고, 누르면 현재 일지 참석자에 추가. 별도 저장소 없이 암호화 보관함의 기존 일지에서 목록을 만든다(평문 브라우저 저장 없음). 이미 넣은 이름과 서명 계정의 등록 직원은 제외, 20명 초과분은 '더 보기' — 커밋 `(기록 예정)` · 작성: Claude Code · 2026-11-15

### Changed
- [T-261026-01] zod 3 → 4: 웹 의존성 트리의 zod 3.25.76을 끌어오던 shadcn CLI를 4.18.0 → 4.22.1(zod ^4.2.0 요구)로 올려 루트 트리를 zod 4.6.7로 통일(shadcn 4.22.x는 게시 2주 미만이나 zod 4를 쓰는 첫 버전대이며 CLI 전용). 앱 코드는 서버(zod 4.5.4)만 zod를 쓰며 변경 없음 — 커밋 `d80c26e` · 작성: Claude Code · 2026-10-26

### Fixed
- [T-261102-02] 새 환경에서 깨지던 테스트 3건 수정(제품 코드 변경 없음): ① 서버 `test/import-accounts.test.ts`가 빌드 결과물 `server/dist`를 쓰는데 `verify:server`가 빌드보다 테스트를 먼저 돌려 첫 실행에 실패 → `server/package.json`에 `pretest`(빌드) 추가. ② 웹 `tests/vault-repository.test.mjs` 멈춘 동기화 테스트: Node의 `AbortSignal.timeout`이 이벤트 루프를 유지하지 않아 시간 초과 전에 실행기가 끝나 이후 7개 취소 → 테스트 중에만 루프 유지 타이머 사용. ③ 위 수정으로 처음 실행된 `tests/editor/pdf.test.mjs` 사진 대기 테스트가 동적 import 시점에 따라 `decode` 호출 전에 단정해 실패 → `decode` 호출을 기다린 뒤 검증 — 커밋 `835ef71` · 작성: Claude Code · 2026-11-02
  - 검증(Node 22, `server/dist` 삭제 후): 웹 타입/린트 통과, 핵심 64/64·편집기 82/82(편집기 3회 반복 모두 통과), 서버 타입·빌드·테스트 49/49 통과. 실패·취소·건너뜀 0.

### Removed
- [T-261026-02] zod 3 부속물 제거: 런타임에 쓰이지 않는 shadcn CLI 의존성을 빼서 루트의 zod·`zod-to-json-schema`(zod 3 시절 변환기)·`@modelcontextprotocol/sdk`(`zod/v3` 호환 import)를 제거. 컴포넌트 추가는 `npx shadcn@4.22.1 add`. `.gitignore` 대상인데 추적되던 오래된 빌드 캐시 `tsconfig.tsbuildinfo`(zod v3 타입 경로 포함)를 git에서 삭제 — 커밋 `9976821` · 작성: Claude Code · 2026-10-26

## [1.2.0] - 2026-10-23

서명 메일 즉시 발송. Scheduler 30분. 웹은 1.1.0과 같다.

### Changed
- [T-261023-01] 서명 메일 즉시 발송: API가 발송 대기열에 넣은 직후 메일 Job을 실행(`TBM_SIGNATURE_DISPATCH_JOB`, 인스턴스당 30초에 1회까지)하고, 워커는 분당 한도를 지키며 대기열이 빌 때까지 보내고(최대 30분, 2분간 못 보내면 종료) 시작 후 45초까지 새 메일을 확인. Scheduler는 재시도·시작 실패 대비 30분 주기 — 커밋 `7b82e3a` · 작성: Claude Code · 2026-10-23
- [T-261023-03] 운영 적용: 메일 Job 이미지 갱신·task 제한 시간 300초→2100초, API 서비스 계정에 메일 Job 한정 `roles/run.invoker`, API `TBM_SIGNATURE_DISPATCH_JOB` 추가, Scheduler `* * * * *`→`*/30 * * * *` — 커밋 없음(인프라 변경) · 작성: Claude Code · 2026-10-23
- [T-261011-06] 랜딩 이미지 저장소와 배포 권한 분리 — 커밋 없음(인프라 변경) · 작성: Claude Code · 2026-10-11

### Security
- [T-261023-02] 빌드 업로드에서 `*.local.md`(`ops.local.md` 운영 식별자) 제외(`.gcloudignore`). 이전 빌드 원본에는 포함되어 있었다 — 커밋 `0736bf9` · 작성: Claude Code · 2026-10-23
- [T-261011-05] `$TBM_ROOT_DOMAIN`을 랜딩으로 넘김(랜딩 세션이 URL 맵 전환). 전환 직후 API `ADDITIONAL_APP_ORIGINS`에서 `https://$TBM_ROOT_DOMAIN` 제거(허용 출처 `legacy.example.test`만) — 커밋 없음(인프라 변경) · 작성: Claude Code · 2026-10-11

## [1.1.0] - 2026-10-11

앱 주소 `$TBM_APP_DOMAIN` 개통.

### Added
- [T-261011-01] 변경 기록 체계 구성: CHANGELOG.md, 공통 작업 절차 AGENTS.md, Claude Code용 CLAUDE.md — 커밋 `9cf5ad6` · 작성: Claude Code · 2026-10-11
- [T-261011-03] `$TBM_ROOT_DOMAIN` 접속 시 `$TBM_APP_DOMAIN` 이동 안내: 동기화 상태(대기 건수·오류·오프라인 보관함)에 따라 이동 버튼 또는 경고 표시. 이전 주소의 앱 서비스워커 해제, 랜딩 공개 후 `/sw.js` 자리에 쓸 해제 스크립트 `public/sw-retire.js` — 커밋 `bc1cc8b` · 작성: Claude Code · 2026-10-11

### Changed
- [T-261011-03] 앱 주소 이전 준비: 공용 로드밸런서에 `$TBM_APP_DOMAIN` 인증서·경로 추가, 메일·참여 링크 기준 주소 `APP_ORIGIN`을 `$TBM_APP_DOMAIN`으로 바꾸는 절차와 랜딩 공개 단계 문서화(`docs/DOMAIN_MOVE.md`, `server/DEPLOYMENT.md`) — 커밋 `bc1cc8b` · 작성: Claude Code · 2026-10-11
- [T-261011-04] 운영 전환: `$TBM_APP_DOMAIN` 인증서 발급·로드밸런서 연결, API·메일 워커 `APP_ORIGIN=https://$TBM_APP_DOMAIN`, 허용 출처 `legacy.example.test`·`$TBM_ROOT_DOMAIN`(랜딩 전환 전까지), TBM 리소스에 `app=tbm` 라벨 — 커밋 없음(인프라 변경) · 작성: Claude Code · 2026-10-11

### Security
- [T-261011-02] AGENTS.md 배포 절차의 운영 식별자(프로젝트 ID·서비스 계정·버킷·서비스·도메인)를 변수로 바꾸고 실제 값을 git 제외 파일 `ops.local.md`로 분리 — 커밋 `8ca545c` · 작성: Claude Code · 2026-10-11

## [1.0.0] - 2026-10-11

기준선. 2026-10-11 이전 이력을 하나로 묶었다. 커밋 `0555d8e` 이전에는 9~10월 작업이 커밋되지 않고 배포되어, 해당 항목은 모두 같은 커밋으로 표기한다.

### Added
- [기준선] TBM 안전기록 PWA 초기 구현(일지 작성·사진·PDF) — 커밋 `c7e7051` · 작성: 미상(사후 기록) · 2026-08-30
- [기준선] 설정 가능한 TBM 작업 흐름 — 커밋 `4e4c209` · 작성: 미상(사후 기록) · 2026-08-31
- [기준선] Cloud Run API·Cloud SQL(PostgreSQL 18)·비공개 GCS 암호문 저장, 사업장 공용 계정 1개와 관리자 승인, Electron 설치형 패키지 — 커밋 `0555d8e` · 작성: 미상(사후 기록) · 2026-09-09
- [기준선] 이메일 OTP 전용 로그인과 서버 암호화 키 보관 — 커밋 `0555d8e` · 작성: 미상(사후 기록) · 2026-09-10
- [기준선] 등록 알림, 운영자의 사업장 공용 계정 직접 생성 — 커밋 `0555d8e` · 작성: 미상(사후 기록) · 2026-09-27
- [기준선] 직원 이메일 관리와 근로자 전자서명(참여 링크·메일 워커, DB 마이그레이션 004) — 커밋 `0555d8e` · 작성: 미상(사후 기록) · 2026-09-29
- [기준선] 교육 3개·업종별 TBM 12개 기본 카드 추가(17개 → 32개) — 커밋 `0555d8e` · 작성: 미상(사후 기록) · 2026-09-29
- [기준선] 새 TBM에 직전 참석자 자동 선택, 전체 선택·해제 토글 — 커밋 `0555d8e` · 작성: 미상(사후 기록) · 2026-09-29
- [기준선] 추가 웹 도메인 `$TBM_ROOT_DOMAIN` 로그인 허용(`ADDITIONAL_APP_ORIGINS`) — 커밋 `0555d8e` · 작성: 미상(사후 기록) · 2026-10-06
- [기준선] 미등록 이메일 로그인 시 안내 문구와 `404 EMAIL_NOT_REGISTERED` — 커밋 `0555d8e` · 작성: 미상(사후 기록) · 2026-10-07
- [기준선] 이메일 없는 근로자 대면 서명, 직원 일괄 등록(최대 500행), 기록 검색·기간/현장 필터·페이지 나누기, CSV 내보내기, 위험요인 조치 추적, 출력 양식(결재란·서명표·위험성표), 폭염·한파 카드 — 커밋 `0555d8e` · 작성: 미상(사후 기록) · 2026-10-11

### Changed
- [기준선] 성능 개선: 지연 로딩, gzip/Brotli 정적 자산 — 커밋 `0555d8e` · 작성: 미상(사후 기록) · 2026-09-20
- [기준선] 편집기 입력 묶음 저장, 오프라인 수정 묶음 업로드, 동기화 시간초과 처리, 느린 접속 시 캐시 화면 먼저 표시, PDF 쪽나눔 개선 — 커밋 `0555d8e` · 작성: 미상(사후 기록) · 2026-10-11
- [기준선] DB 잠금·문장 시간제한 시 재시도 가능한 503 응답, 방치된 임시 업로드 회수, 종료 시 처리 중 요청 대기 — 커밋 `0555d8e` · 작성: 미상(사후 기록) · 2026-10-11

### Fixed
- [기준선] 타이핑 중 자동저장 안내 띠로 화면이 흔들리던 문제 — 커밋 `0555d8e` · 작성: 미상(사후 기록) · 2026-09-30

### Removed
- [기준선] 가입 시 사업장 코드 입력 — 커밋 `0555d8e` · 작성: 미상(사후 기록) · 2026-09-10
- [기준선] 콘텐츠 전체·개별 기본값 복원 — 커밋 `0555d8e` · 작성: 미상(사후 기록) · 2026-09-29

### Security
- [기준선] 계정정보 암호화, RLS·런타임 DB 역할 분리, 다른 사업장 접근 차단 — 커밋 `0555d8e` · 작성: 미상(사후 기록) · 2026-09-09
- [기준선] 실제 고객 계정 목록 `account.xlsx`와 로컬 작업 파일을 git 제외 대상에 추가 — 커밋 `0555d8e` · 작성: Claude Code · 2026-10-11

[Unreleased]: https://github.com/ryu982/tbm/compare/v1.1.0...HEAD
[1.1.0]: https://github.com/ryu982/tbm/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/ryu982/tbm/releases/tag/v1.0.0
