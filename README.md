# orca-tomcat-runner

IntelliJ 없이 작업 트리별 격리 `CATALINA_BASE`와 Gradle 증분 빌드로 로컬 Tomcat 7 인스턴스를 자동 기동·검증·중지하는 독립 CLI 런처(1안)와 Orca 로컬 dev 플러그인(3안) 저장소입니다.

## 구조
- `bin/` · `src/` — 독립 CLI 런처 (`orca-tomcat-runner`, Node.js 24, 외부 런타임 의존성 0)
- `plugin/` — 독립 무빌드 Orca 로컬 dev 플러그인 (`id: "tomcat-runner"`, `ui: "components"`, `execution: "trusted-worker"`)
  - `plugin/src/contract.ts` — CLI `--json` 및 `state.json` v1 단일 원천 계약
- `test/` — 단위·픽스처·보안 지킴이 테스트 (`node --test`)

## 안전 원칙
1. **원본 ERP 작업 트리 무오염:** 대상 ERP 저장소의 추적 파일이나 `META-INF/context.xml`을 수정하지 않습니다.
2. **DEV DB 화이트리스트(fail-closed):** DB 접속 정보와 허용 DEV 대상 목록은 코드가 아니라 `~/.orca-tomcat-runner/config.json`에서 관리하며, 미분류·운영 DB는 JVM 기동 전 차단합니다. *(참고: DB 가드는 외부 HTTP/메일/리포트 연동까지 차단하지 않습니다.)*
3. **로컬 바인드 및 안전한 종료:** HTTP(`18080~18179`)·Shutdown(`18500~18599`)·JDWP(`15005~15104`) 모두 `127.0.0.1`에 바인드하며, 종료 신호 전송 전에 PID·실행경로·`-Dotr.instance`·리스너 소유권을 검증합니다.
