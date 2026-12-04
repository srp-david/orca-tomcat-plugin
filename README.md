# orca-tomcat-runner

IntelliJ 없이 작업 트리별 격리 `CATALINA_BASE`와 Gradle 증분 빌드로 로컬 Tomcat 7 인스턴스를 자동 기동·검증·중지하는 독립 CLI 런처(1안)와 Orca 로컬 dev 플러그인(3안) 저장소입니다.

## 구조
- `bin/` · `src/` — 독립 CLI 런처 (`orca-tomcat-runner`, Node.js 24, 외부 런타임 의존성 0)
- `plugin/` — 독립 무빌드 Orca 로컬 dev 플러그인 (`id: "tomcat-runner"`, `ui: "components"`, `execution: "trusted-worker"`)
  - `plugin/src/contract.ts` — CLI `--json` 및 `state.json` v1 단일 원천 계약
- `test/` — 단위·픽스처·보안 지킴이 테스트 (`node --test`)
  - `test/e2e/erp-gg-smoke.mjs` — 실제 `erp-gg` 워크트리로 돌리는 수동 E2E

## 사용법

```text
node bin/orca-tomcat-runner.mjs <명령> [옵션]

doctor   [--workspace <dir>] [--json]
start    [--workspace <dir>] [--port <n>] [--debug [port]] [--no-build]
         [--context-xml <file>] [--timeout <sec>] [--foreground] [--json]
stop     [--workspace <dir> | --id <hash>] [--force] [--timeout <sec>] [--json]
restart  [--workspace <dir>] [--no-build] [--json]
status   [--workspace <dir> | --all] [--json]
sync     [--workspace <dir>] [--json]
```

- `--workspace`를 생략하면 현재 폴더를 씁니다. 지금은 `erp-gg`만 기동하고 `erp-ggfac`·`erp-dcode`는 `UNSUPPORTED_YET`입니다.
- `start`는 빌드 300초와 준비 확인 120초(`--timeout`으로 변경)를 따로 잽니다.
- `sync`는 화면·JSP·쿼리 등 `src/main/webapp` 파일만 옮깁니다. Java 클래스와 jar가 바뀌었으면 `restart`하세요.
- `restart`는 직전 포트·디버그·`--context-xml` 설정을 다시 씁니다.
- `--json`은 stdout에 문서 하나만 내고 진행 문구는 stderr로 보냅니다. 종료 코드는 성공 0, 실패 1, 인자 오류 2입니다.
- Node는 `node_modules` 아래의 TypeScript를 실행하지 않으므로 전역 설치 대신 이 저장소의 절대 경로로 실행합니다.

## 설정

`~/.orca-tomcat-runner/config.json`(`OTR_HOME`으로 폴더 변경)을 직접 만듭니다. 실제 값은 이 저장소에 넣지 않습니다.

```json
{
  "schemaVersion": 1,
  "tomcatHome": "C:\\Program Files\\Apache Software Foundation\\Tomcat 7.0",
  "jdk8Home": "C:\\Program Files\\Java\\<jdk1.8>",
  "gradleJdkHome": "C:\\Users\\<user>\\.jdks\\<temurin-17>",
  "websquareHome": "C:\\<path>\\websquare_home",
  "allowedDevDatabases": [
    { "name": "erp-gg-dev-oracle", "type": "oracle", "host": "<DEV 호스트>", "port": 1521, "sid": "<DEV SID>" }
  ]
}
```

인스턴스는 `~/.orca-tomcat-runner/instances/<워크트리 해시 12자>/`에 만들고 `state.json`에 상태를 기록합니다. shutdown 토큰은 그 폴더의 `conf/server.xml`과 `shutdown.secret`에만 있습니다.

## 안전 원칙
1. **원본 ERP 작업 트리 무오염:** 대상 ERP 저장소의 추적 파일이나 `META-INF/context.xml`을 수정하지 않습니다. 링크 없이 복사해 배포하고, 앱이 쓰는 `upload/`·`doc/`·`ui/js/language/`도 복사본입니다. Gradle은 저장소 안의 ignore된 `build/`·`.gradle/`에 씁니다.
2. **DEV DB 화이트리스트(fail-closed):** DB 접속 정보와 허용 DEV 대상 목록은 코드가 아니라 `~/.orca-tomcat-runner/config.json`에서 관리하며, 미분류·운영 DB는 JVM 기동 전 차단합니다. 워크트리에 `context.xml`이 없어도 다른 checkout의 것을 쓰지 않습니다. *(참고: DB 가드는 외부 HTTP/메일/리포트 연동까지 차단하지 않습니다.)*
3. **로컬 바인드 및 안전한 종료:** HTTP(`18080~18179`)·Shutdown(`18500~18599`)·JDWP(`15005~15104`) 모두 `127.0.0.1`에 바인드하며, 종료 신호 전송 전에 PID·실행경로·`-Dotr.instance`·리스너 소유권을 검증합니다. 확인되지 않으면 `stale` 또는 `unknown`으로 보고하고 신호를 보내지 않습니다. 강제 종료는 `--force`를 준 때에만, 정상 종료를 먼저 시도하고 소유권을 다시 확인한 PID 하나에만 합니다. shutdown 포트가 이 프로세스의 것으로 확인되지 않으면(이미 닫힌 경우 포함) `--force`도 거부합니다.

`webReady`는 화면이 응답한다는 뜻이고 DB 접속은 확인하지 않습니다(`dbConnectivity: "unverified"`).

## Windows Job Object와 `--foreground`

`start`는 기본으로 JVM을 detached로 띄우므로 CLI가 끝나도 Tomcat이 남습니다. 그러나 CLI를 실행한 셸이 `KILL_ON_JOB_CLOSE` Job Object에 묶여 있으면 **그 셸이 끝날 때 detached JVM도 OS가 함께 종료합니다.** 에이전트의 비대화형 셸 도구에서 실제로 확인한 동작입니다.

- 서버를 오래 쓰려면 Orca 터미널이나 일반 PowerShell처럼 계속 살아 있는 곳에서 `start`하세요.
- 에이전트 도구에서는 기동·확인·중지를 한 프로세스 안에서 이어서 실행하거나, 백그라운드 명령으로 `start --foreground`를 쓰세요.
- `--foreground`는 JVM이 끝날 때까지 CLI가 기다립니다. Ctrl+C(SIGINT)·SIGTERM을 받으면 준비 중에는 기동을 중단하고(`INTERRUPTED`) 띄운 JVM을 정리하며, 준비된 뒤에는 같은 소유권 확인을 거쳐 정상 종료합니다. 다른 터미널의 `stop`도 그대로 동작합니다.
- Windows에서 다른 프로세스가 kill로 보낸 SIGINT·SIGTERM은 핸들러를 거치지 않고 CLI를 바로 끝냅니다. 밖에서 멈출 때는 `stop`을 쓰세요.
- 함께 종료된 인스턴스는 다음 `status`에서 `stale`로 보이며 그대로 다시 `start`할 수 있습니다.

## Orca 플러그인 (`plugin/`)

Orca 상태바와 오른쪽 사이드바에서 현재 워크트리의 Tomcat을 다룹니다. 빌드 단계와 npm 의존성이 없고 `plugin/` 밖 파일을 import하지 않습니다.

- `orca-plugin.json` — 매니페스트. 권한은 `workspace:read`·`settings:own`·`storage:own`만 씁니다.
- `src/worker.ts` — 연결만 합니다. `monitor.ts`(상태 조회·폴링), `actions.ts`(명령과 오래된 요청 차단), `workspace-tracker.ts`, `state-reader.ts`, `status-bar.ts`, `open-panel.ts`
- `src/adapter/` — CLI·`orca.exe` 경로 탐색, 허용 명령 목록, 자식 환경 변수, 실행
- `src/panel.tsx` · `src/protocol.ts` — 선언형 패널과 패널 ↔ worker 계약

동작 원칙:

- 상태는 `state.json`과 PID·loopback 응답으로 판단하고, 폴링할 때 CLI를 띄우지 않습니다. 변경 명령만 `node.exe` + `orca-tomcat-runner.mjs`로 실행합니다.
- `start`·`restart`는 파이프 없이 분리해 띄우므로 worker가 다시 떠도 이어집니다. 플러그인이 꺼져도 CLI와 JVM을 끝내지 않습니다. 단, worker가 `KILL_ON_JOB_CLOSE` Job Object에 묶여 있으면 위 "Windows Job Object와 `--foreground`"의 조건대로 OS가 함께 끝낼 수 있고, 실제 Orca에서의 생존은 아직 확인하지 않았습니다. 워크트리를 지워도 인스턴스는 그대로 두고 "워크트리 없음"으로 표시합니다.
- 기동은 로컬 `erp-gg` 워크트리에서만 됩니다. 원격·WSL·확인되지 않는 작업공간에서는 실행하지 않습니다.
- Orca의 `workspace.list`는 경로가 1,024자를 넘는 행을 빼고 `truncated`로 답합니다. 이때는 활성 대상을 추측하지 않으며, 이미 실행 중인 인스턴스는 목록에서 조회와 중지만 지원합니다.
- 상태바를 누르면 패널을 열기만 합니다.
- 상태 홈은 worker가 하나로 정해 조회와 CLI 실행에 함께 씁니다. Orca는 부모 셸의 임의 환경 변수를 worker에 넘기지 않으므로, 터미널에서 `OTR_HOME`을 바꿔 쓰더라도 Orca 데스크톱에서는 기본 `~/.orca-tomcat-runner`를 씁니다.
- CLI는 설정의 `cliPath`, 없으면 이 저장소의 `bin/`에서 찾습니다. Node는 설정의 `nodePath`, `PATH`, `C:\Program Files\nodejs` 순서로 찾습니다.

## 검증

```text
node --test test/*.test.ts
orca plugin types ./plugin
orca plugin validate ./plugin
orca plugin test ./plugin
orca plugin check ./plugin
node test/e2e/erp-gg-smoke.mjs --workspace <erp-gg 임시 워크트리> --port 18080
```

`orca plugin` 명령은 모의 호스트에서 돌고 Tomcat을 띄우지 않습니다. `plugin/.orca/`는 `types`가 만드는 파일이라 커밋하지 않습니다.

E2E는 실제 Tomcat을 띄우고 DEV DB 설정을 씁니다. 깨끗한 임시 워크트리에서만 실행하세요. `config.json`만 복사한 임시 `OTR_HOME`을 쓰므로 실제 인스턴스는 건드리지 않습니다.
