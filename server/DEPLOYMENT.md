# Cloud SQL PostgreSQL 18 연결 및 운영 절차

운영 환경의 프로젝트와 주소는 비공개 배포 설정에서 가져온다.

**보안 업데이트 적용 필수:** 사업장당 공용 계정 1개, 계정정보 암호화, RLS·런타임 역할 분리가 추가됐다. 이전 환경변수와 DB 소유자 계정으로는 API가 시작되지 않는다.

## 구성

| 계층 | 선택 |
| --- | --- |
| 관계형 DB | Google Cloud SQL for PostgreSQL 18 |
| API | Cloud Run, Node 22, Hono, PostgreSQL Cloud SQL Connector |
| 기록·사진 | 단일 비공개 GCS 버킷의 암호문 객체 |
| 웹 | Cloud Run의 Vinext Node 서버; 같은 도메인에서 로드밸런서가 `/api/v1/*`를 API로 전달 |
| 설치형 | 별도로 서명한 로컬 번들 → 고정한 HTTPS API 주소 |
| 메일 | 설정한 SMTP 제공자, 숫자 6자리 OTP |

Cloud SQL에는 사용자·승인·세션·버전·할당량·암호화 키 묶음을 저장한다. 사진이나 일지 본문은 비공개 GCS의 암호문을 참조한다. DB 관리자가 사진 본문을 조회하거나 서버에서 PDF를 생성하는 기능은 없다.

## 확정할 운영 값

- Google Cloud 프로젝트와 리전, PostgreSQL 18 인스턴스의 `project:region:instance` 연결 이름
- DB 이름과 최소 권한 앱 계정, 마이그레이션용 별도 운영 계정
- 비공개 GCS 버킷, 보존 기간과 데이터 삭제 정책
- 실제 웹 Origin과 Cloud Run API HTTPS 주소
- SMTP 제공자와 검증된 발신 주소, 발신 도메인 인증
- API 서비스 계정, Secret Manager 항목, 백업/PITR 정책
- Cloud Run 최대 인스턴스·동시 요청·메모리, DB 연결 예산

코드의 Connector 기본값은 `PRIVATE`다. 현재 TBM 배포는 `CLOUD_SQL_IP_TYPE=PUBLIC`과 인스턴스의 Connector 강제·TLS 전용 설정을 사용하며 직접 접속 허용 네트워크는 없다. Private IP로 전환할 경우 Cloud Run에서 그 VPC까지 연결되는 네트워크 경로가 함께 필요하다. 서비스 계정의 Cloud SQL Client 권한은 DB 내부 권한과 별도다. GCS 접근 권한은 해당 버킷으로 제한하고, 키·SMTP 비밀·DB 비밀번호·OTP HMAC 비밀은 Secret Manager에서 주입한다. 보관함 접근키는 보관함별 문맥으로 암호화하여 DB에 저장하며 이를 보호하는 마스터키만 Secret Manager에 둔다. 운영 화면 관리자는 다른 사업장 키에 접근할 수 없고, 서버·키 최고권한 운영자는 복호화할 수 있다.

현재 프로세스마다 PostgreSQL 풀의 최대 연결 수는 10이다. Cloud Run 인스턴스 수 × 10에 마이그레이션·관리 작업의 여유를 더해 DB 연결 한도 이내로 설정한다. 업로드는 최대 25MiB를 처리하므로 동시 요청 수와 메모리를 함께 제한하고 실측한다. 운영 API의 요청 시간 제한은 클라이언트/프록시의 60초 제한과 함께 검증한다.

## OTP 전용 로그인 추가 적용

이미 001·002가 적용된 운영 DB는 백업 성공을 확인한 뒤 `runMigrations`로 003만 추가하고 API→웹 순서로 배포한다. nullable 암호화 열 추가이므로 기존 기록·계정·키 묶음을 재작성하거나 OTP를 무효화할 필요가 없다. `assertRuntimeDatabase`는 새 암호화 제약까지 검사한다. 기존 키 보관함은 소유자가 기존 키를 한 번 해제한 뒤 전환하고, 미생성 보관함은 첫 OTP 로그인에서 자동 생성한다. 이전 서버 이미지로 되돌릴 때도 새 열과 기존 암호화 키를 삭제하면 안 된다.

## 연결 순서

1. 확정된 프로젝트에 PostgreSQL 18, 비공개 GCS, 서비스 계정·네트워크를 준비한다. Cloud SQL 자동 백업과 PITR, 복구 대상·보존 기간을 명시한다.
2. `server/.env.example`의 Cloud SQL 설정을 운영 환경에 주입한다. 운영에서는 예시 `DATABASE_URL`을 제거하고 `CLOUD_SQL_INSTANCE`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, `GCS_BUCKET`, `APP_ORIGIN`, `NODE_ENV=production`, SMTP/HMAC 비밀과 `ACCOUNT_ENCRYPTION_KEYS`, `ACCOUNT_ACTIVE_KEY_ID`, `ACCOUNT_LOOKUP_KEY`를 지정한다. 계정 암호화 키와 검색 키는 서로 독립된 32바이트 난수를 canonical base64url로 인코딩하고, DB와 분리된 Secret Manager에서 주입한다.
3. `server/`를 Docker 빌드 컨텍스트로 사용한다. `.dockerignore`와 `.gcloudignore`가 환경 파일·의존성·테스트를 업로드 컨텍스트에서 제외한다. Dockerfile은 비특권 사용자로 API만 시작하며 마이그레이션을 자동 실행하지 않는다.
4. 기존 API를 중지하고 별도 IAM 제한 작업에서 DB 소유자 권한으로 `dist/migrate.js`를 실행한다. `001_initial.sql`·`002_workplaces_and_isolation.sql`·`003_managed_vault_access.sql` 이후 기존 계정/신청 메타데이터를 트랜잭션으로 암호화하고 9개 제약을 검증한다. 기존 OTP 요청은 모두 만료되므로 다시 요청해야 한다. 적용 이력은 `schema_migrations`에 기록한다. 한 번에 한 작업만 실행하고 기존 평문 API로 롤백하지 않는다.
5. 소유자로 `ops/runtime-role.sql`을 실행한다. 별도 LOGIN 역할에 `tbm_api` 그룹을 부여하고 API의 `DB_USER`로 사용한다. 예: 운영자가 만든 `tbm_runtime_login`에 `GRANT tbm_api TO tbm_runtime_login;`을 실행한다. LOGIN 비밀번호는 별도 비밀 관리 도구로 설정하며 SQL 파일에 기록하지 않는다. 이 로그인은 소유자/초고권한 역할의 멤버가 아니어야 하고 다른 경로의 광범위한 권한도 없어야 한다. API는 SUPERUSER/BYPASSRLS/CREATEROLE/CREATEDB 역할 멤버십, 보호 테이블 소유자 멤버십·TRUNCATE, 강제 RLS 및 암호화 마이그레이션 미완료를 검사해 거부한다.
6. API 서비스를 연결하고 Cloud Run의 `APP_ORIGIN`을 실제 웹 출처와 정확히 맞춘다. 추가 웹 도메인은 `ADDITIONAL_APP_ORIGINS`에 쉼표로 구분한 정확한 HTTPS 출처를 지정한다. 예를 들어 `APP_ORIGIN=https://app.tbm.example`, `ADDITIONAL_APP_ORIGINS=https://legacy.example.test`이면 두 주소의 로그인을 허용하고, 새로 생성되는 메일·참여 링크는 `app.tbm.example`을 쓰며 이미 보낸 기존 도메인의 링크도 계속 열린다. 앱이 아닌 페이지(예: 랜딩페이지)를 제공하는 주소는 허용 목록에 넣지 않는다. 로그인 쿠키가 `SameSite=Lax`라 같은 사이트의 하위 도메인 요청에도 전송되므로, 허용된 출처의 스크립트는 로그인한 사용자의 API 응답을 읽을 수 있다. 이 설정은 추가 출처를 지원하는 API 이미지를 먼저 배포해야 적용된다. 와일드카드나 임의 요청 Origin 반영은 허용하지 않는다. 도메인별 로그인 쿠키와 IndexedDB는 별개이므로 새 주소에서 다시 로그인해야 하며 기존 주소의 미동기화 자료가 자동 이전되지는 않는다. 로드밸런서가 API 경로를 직접 전달하는 배포에서는 웹의 `TBM_API_URL`이 필요하지 않다. 웹 서버 프록시를 쓰는 다른 배포 방식에서는 `TBM_API_URL`이 필요하다. 해당 방식에서 `TBM_PROXY_SECRET`과 `TRUSTED_PROXY_SECRET`을 연결하면 신뢰하는 프록시의 IP만 발송 제한에 활용한다.
7. `BOOTSTRAP_ADMIN_EMAIL`의 실제 이메일 등록 OTP 확인 후 [README의 bootstrap 절차](./README.md#initial-administrator)를 별도 운영 환경에서 한 번 실행한다. 정상 API 서비스에 bootstrap 원문 토큰을 넣지 않는다. 이후 사업장명·공용 이메일 가입 신청→이메일 OTP 확인→관리자 재인증→개별 승인 순서로 진행한다. 기존 미지정 계정은 사업장에 최초 지정해야 로그인할 수 있다. 신규 신청은 승인 시 사업장을 생성한다. 사업장명이 없는 기존 신청은 승인 화면에서 기존 사업장을 선택한다. 기존 계정·기록을 다른 사업장으로 자동 통합하지 않는다.
8. 실제 메일함에서 가입→승인→로그인, 등록하지 않은 사용자 차단, 관리자 재인증, 세션 해지, 기록·사진 왕복과 새 기기 복구를 검증한다.
9. 인증·등록 메타데이터 정리와 미확정 업로드 정리를 위한 별도 예약 작업을 구성한다. 명령은 `dist/cleanup-auth.js`, `dist/cleanup-staging.js`다. 전체 사업장을 대상으로 정리할 수 있는 별도 유지관리 DB 역할로 실행한다. API의 제한된 역할로는 전체 staging 객체를 볼 수 없다. 예약 작업 생성 자체는 자동화하지 않았다.
10. DB+GCS의 일관된 복원 절차와 사용자 독립 백업 복구를 훈련한 후 파일럿을 진행한다. GCS의 확정 객체는 정리 작업이 삭제하지 않으며, 과거 버전이 사용량에 계속 포함된다.

## 암호화 키 교체와 복원

계정 필드 키를 교체할 때는 기존 키 ID를 유지한 채 새 키를 키 링에 추가하고 `ACCOUNT_ACTIVE_KEY_ID`를 변경한다. 기존 API를 중지한 후 같은 키 링으로 `migrate`를 실행하면 계정·신청 정보·사업장 이름과 관리형 보관함 접근키를 새 키로 재암호화한다. 복원 대상 백업에 필요한 이전 키는 유지한다. 키를 먼저 삭제하면 데이터를 읽지 못한다. 검색용 `ACCOUNT_LOOKUP_KEY` 교체도 서비스 중지와 전체 lookup 재계산이 필요하다. 원본 키·복구키·OTP는 로그에 출력하지 않는다.

DB 스냅샷/백업, GCS 암호문 객체, 암호화된 보관함 키 묶음과 계정 키의 복원 정책을 함께 검증한다. 계정 필드 변환이 이전 백업·WAL·브라우저 localStorage 평문까지 없애지는 않는다. 기존 자료의 암호화 이전·복원 확인 후 보존 정책에 따라 원본을 처리한다. OTP 전용 계정은 별도 복구코드를 보관하지 않는다. 기존 방식의 백업은 원래 복구코드가 있어야 서버 없이 열 수 있고, 새 백업은 같은 계정 로그인 후 복원한다.

Cloud SQL 저장 매체의 기본 암호화와 고객 관리 키(CMEK)는 별도 설정이다. 실제 인스턴스/백업의 키 설정, GCS 공개 접근 차단, IAM·Secret Manager 권한을 확인하여 출시 증빙에 기록한다. 실제 적용 결과는 위 배포 상태 및 보안 리포트에 기록했다.

## 설치형 연결 조건

설치형 메인 프로세스는 `TBM_API_ORIGIN`과 `TBM_APP_ORIGIN`을 빌드 시 고정한다. 후자는 서버 `APP_ORIGIN`과 맞춘다. 프록시 공유 비밀은 설치본에 넣지 않는다. 따라서 웹·설치형 공용 API의 `REQUIRE_TRUSTED_PROXY` 기본값은 `false`다. 직접 요청은 이메일·서비스 공통 제한과 보수적인 공통 IP 버킷으로 제한한다. 많은 직접 사용자를 수용할 운영 게이트웨이/IP 정책은 실제 부하에서 조정해야 한다.

설치본의 HttpOnly·Secure·SameSite 쿠키는 Electron 메인 프로세스의 전용 세션이 관리한다. `app://`와 HTTPS API 사이의 쿠키 유지·전송은 macOS/Windows 실제 패키지에서 별도 확인해야 한다. 아직 완료된 검증이 아니다. 세션 토큰을 렌더러에 노출하거나 공통 설치본 비밀을 배포하는 우회 방식은 사용하지 않는다.

## 출시 전 확인할 실제 환경

- PostgreSQL 18/Cloud SQL의 네트워크·연결 풀·잠금 경합·부하·장애 복구
- 비공개 버킷·최소 IAM·Secret Manager·로그에 민감 본문/OTP/키가 없는지
- SMTP 발신 도메인과 배달/반송/발송 제한, 운영자 bootstrap 실행 기록
- 최대 사진·대량 이력·용량 초과·오프라인/재접속·저장 공간 부족
- 서명·공증·독립 릴리스 승인과 대상 OS의 설치/로그인/복구
- 인증 구현·암호 포맷의 외부 보안 검토, 보존·삭제·사고 대응 정책

이 목록은 배포 승인 요청이 아니라 아직 실행하지 않은 운영 검증의 인수 기준이다.

공식 기준: [Cloud SQL PostgreSQL 버전](https://docs.cloud.google.com/sql/docs/postgres/db-versions), [Cloud Run에서 Cloud SQL 연결](https://docs.cloud.google.com/sql/docs/postgres/connect-run), [Cloud SQL Node Connector](https://github.com/GoogleCloudPlatform/cloud-sql-nodejs-connector).
