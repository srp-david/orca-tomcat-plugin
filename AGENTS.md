# AGENTS.md

이 저장소(`orca-tomcat-runner`)는 로컬 ERP(`erp-gg` · `erp-ggfac` · `erp-dcode`) 개발용 격리 Tomcat CLI 런처(`bin/`, `src/`)와 무빌드 Orca 로컬 dev 플러그인(`plugin/`)을 함께 관리한다.

## 핵심 규칙
- **외부 런타임 의존성 0개:** Node.js 24 내장 API만 사용한다(`plugin/`도 `package.json`·빌드 단계 없음).
- **단일 원천 계약과 플러그인 경계:** `plugin/src/contract.ts`가 `state.json` 및 CLI `--json` v1 스키마의 단일 원천이다. `plugin/` 내부에서 `..`로 루트 밖 파일이나 외부 모듈을 참조하지 않는다(Orca 2,000-entry/50MiB·경계 제한 준수). 패널(`plugin/src/panel.tsx`)과 worker가 함께 쓰는 모듈(`contract.ts`, `projects.ts`, `settings-format.ts`, `settings-transfer.ts`, `protocol.ts`)에는 `node:*` import를 두지 않는다.
- **지원 ERP 프로젝트:** `erp-gg`(S-Framework 3.1.0) · `erp-ggfac`(S-Framework 3.2.1, 공통 `-Dsfw.profile=local -Dgg.role=web`)과 `erp-dcode`(S-Framework 1.0, `-Ddcode.role=web`, 인스턴스 복사본의 `WEB-INF/web.xml`·`WEB-INF/config/sfw_conf.xml` 7곳 경로 치환 및 `<instance>/log/` 폴더 생성) 3개 프로젝트를 지원한다. 프로젝트 목록과 키 규칙은 `plugin/src/projects.ts`에서 관리한다.
- **설정·DB 가드·내보내기 정책:**
  - `plugin/orca-plugin.json`은 최소 권한 4개(`workspace:read`·`settings:own`·`storage:own`·`secrets:own`)와 설정 21칸(프로젝트별 6칸 × 3 + 공통 3칸, `<프로젝트>.httpPortRange` 포함)만 선언한다.
  - HTTP 포트 대역(`<프로젝트>.httpPortRange` / `OTR_HTTP_PORT_RANGE`)의 파싱·검증 단일 원천은 `plugin/src/contract.ts`(`parseHttpPortRange`)다. 빈 값은 프로젝트 기본 대역(`erp-gg` `18080-18109`, `erp-ggfac` `18110-18139`, `erp-dcode` `18140-18169`), 단일 포트(`8082`)·범위(`8082-8090`, `1024~65535` 정수, 선행 0 불가)를 지원하며 내부 예약 대역(`shutdown 18500~18599` · `JDWP 15005~15104`)과 겹치면 저장·CLI(`CONFIG_INVALID`) 모두 차단한다. 타 프로젝트 유효 대역과 겹칠 때는 `설정`·`실행` 탭에 경고를 표시하되 저장·기동은 허용한다(`공유` 탭 내보내기·가져오기 미포함).
  - 개발 DB 허용 목록(`devDatabases`·`allowed-dev-databases.json`)은 폐기되어 기동 판정에 쓰지 않으며(남은 설정 값은 자동 비움, 호스트 가림에만 참고), 모든 프로젝트 운영 DB 접속의 합집합 지문(`prod-fingerprints.json` / `OTR_PROD_FINGERPRINTS`)으로 운영 DB만 차단한다.
  - 운영 비밀번호는 `secrets:own`(`prodPasswords.<프로젝트>`)에만 보관하며 파일·설정 내보내기(`plugin/src/settings-transfer.ts`)·출력에 포함하지 않는다. 운영 DB 기동은 패널 두 단계 확인(`--allow-prod` + `OTR_PROD_DATABASES`)으로만 허용한다.
  - 패널(`plugin/src/panel.tsx`)은 4개 탭(`실행`·`인스턴스`·`설정`·`공유`)으로 구성하며, 설정 내보내기·가져오기는 `공유` 탭에 분리한다. `설정` 탭의 `운영 DB 접속`·`실행 경로 (고급)`·`HTTP 포트 대역 (고급)` 구역은 문제가 없으면 기본 접힘이며 오류·검증 실패·차단 문제 시 자동 펼침된다.
  - 패널의 비차단 상태 경고·팁은 닫기(×)와 그려진 지 10초 뒤 자동 숨김을 둔다(10초는 탭, 실행 탭은 고른 작업트리까지 그려진 곳마다 센다). 숨김은 패널이 열쇠만 `runner.hideNotices`로 보내고 worker가 차례로 합쳐 `storage:own`(`settingsTips`)에 내용 해시 열쇠로 기록하며(패널은 읽기만, 글이 바뀌면 다시 표시), 결과 안내는 숨김을 기억하지 않는다. 기동·저장을 막는 오류, 운영 DB 실행 중 표시, 두 단계 확인 상자에는 닫기와 자동 숨김이 모두 없고, 실패 결과는 닫기(×)만 있고 자동으로 숨지 않는다.
- **민감정보·공개 저장소 위생:** 실제 DB 호스트·사설 IPv4·이메일·사용자 홈 경로·SID·계정·비밀번호·토큰은 코드·문서·테스트 픽스처에 절대 넣지 않는다. 모든 DB 테스트는 가짜 호스트/계정 픽스처를 사용한다. 커밋 메시지에 `Co-Authored-By` 줄을 넣지 않고, `.local`/`.scratch`/`.vstack`/`plugin/.orca` 등 미추적·생성 파일은 커밋하지 않는다.
- **원본 ERP 저장소 보호:** 대상 ERP 저장소의 Git 추적 파일·체크아웃·메인 checkout을 수정하지 않는다. 하드링크·정션 배포와 `allowLinking`을 쓰지 않는다.
- **Windows 실행 안전:** `child_process` 호출에서 `shell: true`·`exec`/`spawnSync`/`taskkill`을 쓰지 않는다. Gradle은 JDK 17 `java.exe -jar gradle/wrapper/gradle-wrapper.jar`로, Tomcat은 JDK 8 `java.exe` + `org.apache.catalina.startup.Bootstrap`으로 직접 기동한다.
- **문서 구성:** 루트 `README.md`는 한눈에 파악하는 랜딩 요약으로 유지하고, 상세 명세는 `docs/getting-started.md`(초기 설정·경로·하위 호환·공유), `docs/security-and-prod-mode.md`(안전 원칙·DB 가드·운영 모드·마스킹·남은 위험), `docs/cli-and-plugin.md`(CLI·스테이징·인스턴스 정리·Orca 4탭 패널·지원 범위·검증)에 분리 관리한다.

## 검증 명령
```text
node --test test/*.test.ts
orca plugin types ./plugin
orca plugin validate ./plugin
orca plugin test ./plugin
orca plugin check ./plugin
```
- `node --test test/*.test.ts`는 단위·통합 테스트와 보안 가드(`test/security-guard.test.ts`)·플러그인 경계/매니페스트 가드(`test/plugin-guards.test.ts`)를 포함한다.
- `orca plugin types ./plugin`이 생성하는 `plugin/.orca/`는 커밋하지 않는다.
