# 앱 주소 이전: tbm.example → app.tbm.example

2026-10-11 결정. `tbm.example`은 랜딩페이지로 바꾸고 앱은 `app.tbm.example`로 옮긴다. 기존 앱 도메인도 유지한다. 실제 프로젝트·IP·인증서 이름은 `ops.local.md`(git 제외)에 있다.

## 왜 단계적으로 옮기나

- 로그인 쿠키(`__Host-`)와 기기 내 저장소(IndexedDB)는 주소별로 따로 보관된다. `tbm.example`에서만 저장하고 서버로 보내지 못한 기록은 새 주소에서 보이지 않는다. 그래서 전환 기간에 `tbm.example`의 앱이 동기화 상태를 보여주고, 저장을 마친 뒤 이동하도록 안내한다(`lib/domain-move.ts`, `app/domain-move-notice.tsx`).
- `tbm.example`에 등록된 앱 서비스워커는 랜딩으로 바뀐 뒤에도 남는다. 응답이 2.5초를 넘으면 캐시된 옛 앱 화면을 랜딩 대신 보여준다. 전환 기간에 `tbm.example`에서 앱을 연 기기는 앱이 직접 해제하고, 그 뒤 방문하는 기기는 `/sw.js` 자리에 제공하는 해제 스크립트(`public/sw-retire.js`)가 정리한다.
- 로그인 쿠키가 `SameSite=Lax`라 `tbm.example` 페이지에서 보낸 요청에도 `app.tbm.example` 쿠키가 전송된다. 랜딩을 공개할 때 `tbm.example`을 API 허용 목록에서 빼지 않으면 랜딩 페이지의 스크립트가 로그인한 사용자의 API 응답을 읽을 수 있다.

이 문서의 `tbm.example`(이전 주소)과 `app.tbm.example`(새 주소)은 자리표시자다. 실제 주소는 소스에 두지 않고 웹 빌드 환경변수로 준다. 쉼표로 구분한 `이전호스트=https://새출처` 쌍이며, 설정하지 않으면 이동 안내와 서비스워커 해제가 동작하지 않는다.

```sh
NEXT_PUBLIC_MOVED_APP_HOSTS=tbm.example=https://app.tbm.example npm run build:node
```

운영 전환에 필요한 DNS, 인증서와 백엔드 구성은 비공개 운영 문서에서 관리합니다.

## 사용자 안내 문구(공지용)

- 앱 주소가 `app.tbm.example`로 바뀝니다. 같은 이메일로 다시 로그인하면 서버에 저장된 기록이 그대로 이어집니다.
- `tbm.example`에서 작성 중인 기록이 있으면 화면 상단 안내에 따라 동기화를 마친 뒤 이동하세요.
- 홈 화면에 설치한 앱은 `app.tbm.example`에서 다시 설치해 주세요.
