# 작업 공통 절차 (AGENTS.md)

사람, Codex, Cursor, Claude Code 등 이 저장소를 바꾸는 모든 작업자가 따르는 절차다. 여러 도구가 같은 폴더를 번갈아 수정하므로, 누가 무엇을 바꿨는지 다음 작업자가 기록만 보고 알 수 있게 하는 것이 목적이다.

제품·운영 사실은 아래 문서가 원본이다. 이 파일에 옮겨 적지 않는다.
- 사용자 흐름·구성: [README.md](README.md)
- 서버·DB 운영, 마이그레이션, 키 교체: [server/DEPLOYMENT.md](server/DEPLOYMENT.md)

## 1. 기록 파일 역할

| 파일 | 담는 내용 | 갱신 시점 |
|---|---|---|
| `CHANGELOG.md` | 버전별 변경 내용, `LAST-RECORDED-COMMIT` 표식, 인수인계(진행 중·막힘) | 모든 변경 |
| 비공개 배포 기록 | 리비전, 빌드 ID, 검증 결과 및 롤백 대상 | 운영 배포할 때 |
| `IMPLEMENTATION_STATUS.md` | 설계·검토 당시 기록 | 설계가 바뀔 때만 |

## 2. 변경 1건 표준 절차

1. **등록**: `CHANGELOG.md`의 `[Unreleased]` 해당 분류(Added / Changed / Fixed / Removed / Security)에 항목을 먼저 적는다. 태스크ID는 GitHub 이슈가 있으면 `#번호`, 없으면 `T-YYMMDD-NN`(날짜+당일 순번).
2. **작업**: 요청 범위만 바꾼다.
3. **검증**: 아래를 실행하고 결과(통과 수, 실패·건너뜀)를 그대로 남긴다.
   - 웹: `npm run typecheck && npm run lint && npm test`
   - 서버: `npm run verify:server`
   - 로컬 Node 24에서 `server/test/signatures.test.ts`가 V8 Wasm 내부 오류(`Fatal error … Check failed: end > addr`)로 중단될 수 있다. PGlite 런타임 문제이며 테스트 실패가 아니다. 그 파일만 `cd server && node --import tsx --test test/signatures.test.ts`로 다시 돌려 확인한다. 운영은 Node 22다.
4. **기록**: 항목 형식은 `- [태스크ID] 설명 — 커밋 \`해시\` · 작성: 도구/담당 · 날짜`.
5. **커밋**: 코드와 CHANGELOG 항목을 함께 커밋한다. 커밋 해시는 커밋 뒤에 정해지므로, 해시 기입과 `LAST-RECORDED-COMMIT` 갱신은 amend하지 않고 별도 `[기록]` 커밋으로 한다. amend하면 해시가 다시 바뀌어 기록이 어긋난다.
6. **인수인계**: 끝내지 못한 일은 `[Unreleased]`의 `### 인수인계`에 `⏳`(진행 중) 또는 `⛔`(막힘: 이유와 필요한 것)으로 남긴다. 테스트 없이 바뀐 핵심 로직(암호화, 동기화, 서명, 권한)은 `⛔`로 적는다.

## 3. 미기록 변경 정리

세션을 시작할 때와 다른 도구로 작업한 뒤에 확인한다.

```bash
git log --oneline <LAST-RECORDED-COMMIT>..HEAD
git status --short
```

- `[기록]` 커밋(CHANGELOG.md만 바뀐 커밋)은 제외한다.
- 나머지 커밋은 `git show --stat <해시>`로 내용을 확인하고 `[Unreleased]`에 `(사후 기록)`을 붙여 추가한 뒤, `[기록]` 커밋으로 표식을 갱신한다.
- 커밋되지 않은 변경은 작성자를 알 수 없다. 되돌리거나 덮어쓰지 말고 사용자에게 묻는다.
- 이 폴더는 Google Drive 동기화 폴더다. 다른 도구로 운영 배포를 하면 커밋 없이 코드가 운영에 올라갈 수 있다. 운영과 로컬이 같은지는 4-1의 방법으로 확인한다.

## 4. 운영 배포 (Google Cloud)

프로젝트 ID, 서비스 계정, 버킷, 서비스 이름, 도메인 같은 실제 값은 git에서 제외한 `ops.local.md`에 있다. 저장소가 공개되더라도 내부 구성이 드러나지 않게 하기 위해서다. 이 문서와 커밋에는 실제 값 대신 아래 변수만 쓴다. `ops.local.md`가 없으면 운영 담당자에게 받는다.

`$TBM_PROJECT` `$TBM_REGION` `$TBM_BUILD_SA` `$TBM_SOURCE_BUCKET` `$TBM_API_SERVICE` `$TBM_WEB_SERVICE` `$TBM_MAIL_JOB` `$TBM_DOMAINS`

배포 명령 앞에 `ops.local.md`의 `export` 줄을 실행한다. 로컬 gcloud 기본 프로젝트가 운영과 다르므로 모든 명령에 `--project`와 `--region`을 붙인다.

1. **범위 확인**: 현재 운영 리비전을 조회하고, 직전 빌드 원본(`$TBM_SOURCE_BUCKET/source/…tgz`, `gcloud builds describe <ID>`로 경로 확인)을 받아 로컬과 파일 단위로 비교한다. 의도하지 않은 변경이 섞여 배포되는 것을 막기 위해서다.
2. **검사**: 2-3의 검증을 모두 통과시킨다.
3. **빌드**: 전용 빌드 계정과 소스 버킷을 쓴다.
   ```bash
   gcloud builds submit . --project "$TBM_PROJECT" --region "$TBM_REGION" --config cloudbuild.yaml --service-account "$TBM_BUILD_SA" --gcs-source-staging-dir "$TBM_SOURCE_BUCKET/source"
   ```
4. **0% 기동**: API → 웹 순서로 `gcloud run deploy <서비스> --image <digest 이미지> --no-traffic --tag <태그>`. 배포 전후 서비스 spec을 비교해 이미지 외 설정(환경변수, 비밀 참조, 리소스, ingress)이 그대로인지 확인하고, 리비전 Ready와 STARTUP probe 성공을 로그로 확인한다. 서비스가 로드밸런서 경유 요청만 받으므로 태그 URL은 외부에서 404가 정상이다.
5. **전환**: `gcloud run services update-traffic <서비스> --to-revisions <리비전>=100`. `$TBM_DOMAINS`의 모든 도메인에서 `/healthz` ok, 비로그인 `/api/v1/me` 401, 로그인 화면을 확인하고 ERROR·5xx 로그가 없는지 본 뒤 `--remove-tags`로 태그를 지운다.
6. **기록**: 실제 배포 증빙은 git 밖의 비공개 운영 기록에 남기고, CHANGELOG에는 기능과 버전만 적는다.

- DB 마이그레이션이 있으면 [server/DEPLOYMENT.md](server/DEPLOYMENT.md) 절차대로 백업 성공을 먼저 확인한다.
- 메일 워커 Job `$TBM_MAIL_JOB`은 별도 이미지를 쓴다. `server/src/signature-dispatch.ts`, `dispatch-signatures.ts`, `mail.ts`가 바뀐 경우에만 Job 이미지를 갱신한다.
- 운영 자료(실제 사업장·일지·메일)로 시험하지 않는다. 고객 데이터가 섞이거나 실제 메일이 나가기 때문이다.

## 5. 버전 규칙

- MAJOR: 저장 데이터 비호환. 보관함 암호문·백업 형식, DB 스키마, API 계약을 이전 버전이 읽지 못하게 바뀌는 경우.
- MINOR: 기능 추가, 하위 호환 DB 마이그레이션, 기본 콘텐츠 카드 추가·변경.
- PATCH: 버그 수정, 문서, 리팩터링, 설정.
- 운영 배포할 때 `[Unreleased]`를 `## [x.y.z] - YYYY-MM-DD`로 바꾸고 `git tag vX.Y.Z`를 붙인다. 태그 push는 사용자 확인 후에 한다.
- `package.json`의 `version`(0.1.0)은 빌드에 쓰이지 않는다. 버전 기준은 CHANGELOG와 git 태그다.

## 6. 커밋하지 않는 파일

- `account.xlsx`: 실제 고객사명과 이메일이 들어 있다.
- `.env*`(`.env.example` 제외): 운영 비밀값.
- `.manual-build/`: 설명서 제작용 임시 파일.
- `*.local.md`(`ops.local.md` 등): 운영 식별자. 4장 참조.
- `internal/`, `deliverables/`: 보안 검토·사업 기획·배포 증빙 같은 내부 문서와 배포용 산출물.

모두 `.gitignore`에 있다. 새 파일을 추가하기 전에 실제 고객 정보나 비밀값이 없는지 확인한다.

## 7. 공개 저장소 작성 규칙

이 저장소는 공개된다. 커밋·PR·이슈에 쓴 내용은 나중에 지워도 GitHub에 남을 수 있으므로 올리기 전에 확인한다.

- 커밋 작성자 이메일은 개인 주소 대신 GitHub noreply 주소(`ID+계정@users.noreply.github.com`)를 쓴다. 커밋 전에 `git config user.email`로 확인한다.
- 커밋 메시지, PR·이슈의 제목·본문·댓글에 운영 식별자(4장 변수의 실제 값, 리비전·빌드 ID), 실제 사업장·이용자 정보, 로컬 경로를 쓰지 않는다.
- 화면 캡처와 예시 자료에는 `example.com` 주소와 가상의 이름·사업장만 쓴다.
- 아직 조치하지 않은 보안 문제는 공개 문서·이슈에 적지 않는다. 제보 절차는 [SECURITY.md](SECURITY.md)를 따른다.
