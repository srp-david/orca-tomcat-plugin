# orca-tomcat-runner

IntelliJ 없이 ERP 작업트리마다 따로 격리한 로컬 Tomcat 7을 빌드·기동·확인·중지하는 CLI와, 그 CLI를 Orca에서 다루는 로컬 dev 플러그인입니다.

## 무엇을 해 주나

- **작업트리별 격리 Tomcat:** 작업트리마다 `CATALINA_BASE`를 따로 만들고, Gradle 증분 빌드 결과와 webapp을 그 안에 복사해 Tomcat 7을 띄웁니다. 여러 작업트리를 동시에 띄워도 포트·로그·세션·WebSquare 홈이 섞이지 않습니다.
- **원본 작업트리 무오염:** 원본 ERP 저장소의 추적 파일과 `META-INF/context.xml`은 건드리지 않습니다. Tomcat은 복사본만 봅니다.
- **DEV DB만 허용:** 기동 전에 DB 접속 설정을 허용 목록과 대조해, 운영 DB나 판정할 수 없는 접속이 있으면 JVM을 띄우지 않습니다.
- **두 가지 쓰는 법:** 독립 CLI 런처 `orca-tomcat-runner`(1안, Node.js 24, 외부 런타임 의존성 0)와 Orca 로컬 dev 플러그인 `tomcat-runner`(3안)입니다. 플러그인은 CLI를 호출하는 얇은 UI입니다.

![원본 작업트리, DB 가드, 인스턴스 폴더, Tomcat JVM의 관계](docs/images/instance-layout.svg)

Tomcat 설치본(`CATALINA_HOME`)은 모든 인스턴스가 함께 쓰고, `CATALINA_BASE`는 `~/.orca-tomcat-runner/instances/<워크트리 해시 12자>/`에 작업트리마다 하나씩 둡니다. DB 접속 설정은 DB 가드를 통과한 것만 인스턴스에 들어갑니다.

## 빠른 시작

Windows 기준입니다. Node.js 24 이상, JDK 8(Tomcat 실행), JDK 17(Gradle 실행), Tomcat 7 설치본, WebSquare 홈 폴더가 필요합니다.

1. **설정 파일 만들기:** `~/.orca-tomcat-runner/config.json`을 [설정](#설정)의 예시대로 직접 만듭니다.
2. **점검:** 대상 작업트리에서 설정과 DB 접속을 점검합니다. Tomcat은 띄우지 않습니다.

   ```text
   node <이 저장소>/bin/orca-tomcat-runner.mjs doctor --workspace <erp-gg 작업트리>
   ```

3. **기동:** 빌드·복사·기동·준비 확인까지 한 번에 합니다. 끝나면 `http://127.0.0.1:<포트>/hypertexERP/` 주소를 알려 줍니다.

   ```text
   node <이 저장소>/bin/orca-tomcat-runner.mjs start --workspace <erp-gg 작업트리>
   ```

4. **확인·중지:** `status`로 상태를 보고, `stop`으로 끕니다.

Node는 `node_modules` 아래의 TypeScript를 실행하지 않으므로 전역 설치 대신 이 저장소의 절대 경로로 실행합니다. 에이전트 도구에서 띄울 때는 먼저 [Windows Job Object와 `--foreground`](#windows-job-object와---foreground)를 읽어 주세요.

## 명령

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

| 명령 | 하는 일 |
|---|---|
| `doctor` | 작업트리 종류, `config.json`, `context.xml`, DB 가드를 점검합니다. Tomcat은 띄우지 않습니다. |
| `start` | 빌드하고 인스턴스 폴더에 복사한 뒤 Tomcat을 띄우고 준비될 때까지 기다립니다. |
| `stop` | 소유권을 확인한 뒤 Tomcat을 정상 종료합니다. `--id`로 워크트리가 지워진 인스턴스도 끌 수 있습니다. |
| `restart` | 끄고 다시 `start`합니다. |
| `status` | 현재 작업트리, 또는 `--all`로 모든 인스턴스의 상태를 보여 줍니다. |
| `sync` | 인스턴스 폴더에 화면·JSP·쿼리 같은 webapp 파일만 다시 맞춥니다. JVM은 그대로 둡니다. |

- `--workspace`를 생략하면 현재 폴더를 씁니다.
- `start`는 빌드 300초와 준비 확인 120초(`--timeout`으로 변경)를 따로 잽니다. `--no-build`면 빌드를 건너뜁니다.
- `--port`를 주지 않으면 HTTP 포트를 자동으로 고릅니다. 직전에 쓰던 포트가 비어 있으면 다시 씁니다. `--debug`는 JDWP를 켜고, 포트를 생략하면 자동으로 고릅니다.
- `--context-xml`로 작업트리 밖의 `context.xml`을 명시할 수 있습니다. 명시하지 않으면 작업트리의 `src/main/webapp/META-INF/context.xml`만 씁니다.
- `--json`은 stdout에 문서 하나만 내고 진행 문구는 stderr로 보냅니다. 종료 코드는 성공 0, 실패 1, 인자 오류 2입니다.

### `start`가 하는 일

![start 명령의 단계: DB 가드, 포트 할당, Gradle 빌드, 배포 복사, Tomcat 설정 작성, JVM 기동, 준비 확인](docs/images/start-flow.svg)

각 단계의 `phase`는 `state.json`에 그대로 기록되므로 `status`와 플러그인이 진행 상황을 읽을 수 있습니다. DB 가드는 인스턴스 잠금을 잡기 전에 돌기 때문에, 막히면 포트도 잡지 않고 끝납니다.

## 동기화와 다시 시작

어느 쪽을 쓸지는 무엇을 바꿨는지로 정합니다.

| 바꾼 것 | 쓸 명령 | 이유 |
|---|---|---|
| 화면·JSP·쿼리 등 `src/main/webapp` 파일 | `sync` | 실행 중인 JVM을 그대로 두고 파일만 맞춥니다. |
| Java 클래스, jar | `restart` | JVM이 잡고 있는 클래스와 jar는 `sync`가 바꾸지 않습니다. |

- `sync`는 한 번이라도 `start`한 작업트리에서만 됩니다. `src/main/webapp`을 맞추고, `WEB-INF/config/sfw_conf.xml`은 DB 가드로 다시 검사한 뒤 검사본을 배포합니다.
- `restart`는 직전 포트·디버그·`--context-xml` 설정을 다시 씁니다. 새 설정이 DB 가드에 막히면 실행 중인 서버를 끄기 전에 멈춥니다. `--no-build`를 주지 않으면 빌드도 다시 합니다.

`sync`(그리고 `start`의 webapp 복사)는 경로마다 정책을 다르게 적용합니다(`src/staging.ts`). 경로는 `src/main/webapp` 기준이며 대소문자를 가리지 않습니다.

| 경로 | 정책 | 동작 |
|---|---|---|
| 아래에 없는 모든 파일 (`doc/template/` 포함) | source | 원본과 같게 맞추고, 원본에 없는 파일은 지웁니다. 수정 시각과 크기로 비교합니다. |
| `upload/`, `doc/`, `ui/js/language/`, `WEB-INF/xfw/`, `WEB-INF/log/` | seed | 앱이 실행 중에 쓰는 곳입니다. 원본이 더 새로울 때만 덮어쓰고, 지우지 않습니다. |
| `WEB-INF/classes/`, `WEB-INF/lib/`, `WEB-INF/config/sfw_conf.xml` | ignore | webapp 동기화가 다루지 않습니다. classes와 jar는 `start`·`restart`가, `sfw_conf.xml`은 검사본으로 따로 배포합니다. |
| `META-INF/context.xml` | 배포 안 함 | 복사하지 않습니다. DB 접속은 검사를 통과한 `Resource`만 인스턴스의 Context 설정에 넣습니다. |
| 심볼릭 링크·정션 | 거부 | 복사본에 쓸 때 원본이 바뀌지 않도록, 원본 안에서 링크를 만나면 `STAGING_FAILED`로 멈춥니다. |

`start`는 여기에 더해 `WEB-INF/classes`를 빌드 결과로 통째 교체하고 `work/`(JSP 캐시)를 비우며, jar는 `WEB-INF/lib`와 `libs/`에서 모읍니다(`servlet-api-2.4.jar` 제외).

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

| 키 | 뜻 |
|---|---|
| `tomcatHome` | 함께 쓰는 Tomcat 7 설치본(`CATALINA_HOME`). `bin/bootstrap.jar`·`bin/tomcat-juli.jar`가 있어야 합니다. |
| `jdk8Home` | Tomcat JVM을 띄울 JDK 8. |
| `gradleJdkHome` | Gradle wrapper를 실행할 JDK(예: Temurin 17). |
| `websquareHome` | 원본 WebSquare 홈(`config/websquare.xml` 필요). `config/`·`license/`를 인스턴스마다 복사해 씁니다. |
| `allowedDevDatabases` | 접속을 허용할 DEV DB 목록. 하나 이상 필요하며 지금은 `oracle`만 지원합니다. |

경로는 모두 절대 경로여야 합니다. 인스턴스는 `~/.orca-tomcat-runner/instances/<워크트리 해시 12자>/`에 만들고 `state.json`에 상태를 기록합니다. shutdown 토큰은 그 폴더의 `conf/server.xml`과 `shutdown.secret`에만 있습니다.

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

Orca 상태바와 오른쪽 사이드바 패널에서 로컬 `erp-gg` 작업트리의 Tomcat을 다룹니다. 빌드 단계와 npm 의존성이 없고 `plugin/` 밖 파일을 import하지 않습니다.

![패널·상태바, worker 모듈, CLI, 인스턴스 상태의 관계](docs/images/plugin-architecture.svg)

### 화면과 명령

- **작업트리 선택기:** 패널은 Orca에 열린 로컬 `erp-gg` 작업트리 중 하나를 골라 다룹니다. ERP가 아닌 작업공간(봇 채팅 등)에 있어도 고를 수 있고, 고른 작업트리는 `storage:own`에 기억합니다. ERP 작업트리 탭으로 옮기면 선택도 따라갑니다.
- **패널 버튼:** 기동(디버그 포함)·재시작·동기화·중지는 패널에서 고른 작업트리를 대상으로 합니다.
- **명령 팔레트:** `Tomcat: Start / Start (JDWP Debug) / Stop / Restart in current worktree`는 지금 활성인 워크트리를, `Tomcat: Refresh status`는 전체 상태를 다룹니다.
- **상태바:** 누르면 패널을 열기만 합니다.
- **기동 전 DB 상태 배지:** 고른 작업트리에 `doctor --json`을 돌려 `DEV 준비됨`·`운영 DB 차단 예정`·`context.xml 없음`·`DB 설정 확인 필요`·`사전 진단 불가` 중 하나를 보여 줍니다. `context.xml`·`sfw_conf.xml`·`config.json`의 수정 시각과 크기가 그대로면 이전 결과를 다시 씁니다. 배지는 미리보기일 뿐이고, 실제 차단은 `start`할 때 CLI가 다시 판정합니다.

### 동작 원칙

- 상태는 `state.json`과 PID·loopback 응답으로 판단하고, 폴링할 때 CLI를 띄우지 않습니다. 패널이 보이면 `pollIntervalSeconds`(기본 10초, 5~120초)마다, 보이지 않으면 그 3배(최소 30초)마다 읽고, `state.json`이 바뀌면 바로 다시 읽습니다.
- CLI는 변경 명령(`start`·`restart`·`sync`·`stop`)과 DB 배지용 `doctor`에만 `node.exe` + `orca-tomcat-runner.mjs`로 실행합니다. `doctor`는 패널에서 작업트리를 고르거나 새로고침할 때, 그리고 패널이 보이는 동안 선택이 바뀌거나 패널을 열 때 돌고, 10초 안에 끝나지 않으면 그 자식만 끝냅니다. 상태 폴링과 팔레트 새로고침에서는 돌리지 않습니다.
- `start`·`restart`는 파이프 없이 분리해 띄우므로 worker가 다시 떠도 이어집니다. 플러그인이 꺼져도 CLI와 JVM을 끝내지 않습니다. 단, worker가 `KILL_ON_JOB_CLOSE` Job Object에 묶여 있으면 위 "Windows Job Object와 `--foreground`"의 조건대로 OS가 함께 끝낼 수 있습니다.
- 실제 Orca에서 `erp-gg` 작업트리를 플러그인으로 기동하면 정상 동작하고, Tomcat을 켠 채 패널을 닫았다 다시 열어도 Tomcat이 계속 살아 있는 것을 확인했습니다(2026-12-04). Orca를 재시작하거나 플러그인을 다시 불러온 경우의 생존은 아직 확인하지 않았습니다.
- 워크트리를 지워도 인스턴스는 그대로 두고 "워크트리 없음"으로 표시합니다.
- 기동은 로컬 `erp-gg` 작업트리에서만 됩니다. 원격·WSL·확인되지 않는 작업공간에서는 실행하지 않습니다.
- 명령은 실행 직전에 대상을 다시 대조합니다. 누른 뒤 선택이나 활성 워크트리가 바뀌었으면 실행하지 않고 다시 누르라고 알립니다.
- Orca의 `workspace.list`는 경로가 1,024자를 넘는 행을 빼고 `truncated`로 답합니다. 이때는 활성 대상을 추측하지 않으며, 이미 실행 중인 인스턴스는 목록에서 조회와 중지만 지원합니다.
- 상태 홈은 worker가 하나로 정해 조회와 CLI 실행에 함께 씁니다. Orca는 부모 셸의 임의 환경 변수를 worker에 넘기지 않으므로, 터미널에서 `OTR_HOME`을 바꿔 쓰더라도 Orca 데스크톱에서는 기본 `~/.orca-tomcat-runner`를 씁니다.
- CLI는 설정의 `cliPath`, 비어 있으면 이 저장소의 `bin/`에서 찾습니다. Node는 설정의 `nodePath`를 쓰고, 비어 있으면 `PATH`, `C:\Program Files\nodejs` 순서로 찾습니다.

### 파일 구성

- `orca-plugin.json` — 매니페스트. 권한은 `workspace:read`·`settings:own`·`storage:own`만 씁니다.
- `src/worker.ts` — 연결만 합니다. `monitor.ts`(상태 조회·폴링), `actions.ts`(명령과 오래된 요청 차단), `db-preview.ts`(기동 전 DB 배지), `workspace-tracker.ts`(로컬 ERP 작업트리 찾기), `state-reader.ts`, `status-bar.ts`, `open-panel.ts`
- `src/adapter/` — CLI·`orca.exe` 경로 탐색, 허용 명령 목록, 자식 환경 변수, 실행
- `src/panel.tsx` · `src/protocol.ts` — 선언형 패널과 패널 ↔ worker 계약

## 저장소 구성

- `bin/` · `src/` — 독립 CLI 런처 (`orca-tomcat-runner`, Node.js 24, 외부 런타임 의존성 0)
- `plugin/` — 독립 무빌드 Orca 로컬 dev 플러그인 (`id: "tomcat-runner"`, `ui: "components"`, `execution: "trusted-worker"`)
  - `plugin/src/contract.ts` — CLI `--json` 및 `state.json` v1 단일 원천 계약
- `test/` — 단위·픽스처·보안 지킴이 테스트 (`node --test`)
  - `test/e2e/erp-gg-smoke.mjs` — 실제 `erp-gg` 워크트리로 돌리는 수동 E2E
- `docs/` — README 그림. `docs/diagrams/`의 HTML이 원본이고 `docs/images/`의 SVG는 거기서 내보낸 것입니다.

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

## 지원 범위

- **ERP:** 지금은 `erp-gg`만 기동합니다. `erp-ggfac`·`erp-dcode`는 알아보지만 `UNSUPPORTED_YET`으로 거부하고, 그 밖의 폴더는 `UNSUPPORTED_WORKSPACE`입니다. 작업트리는 `settings.gradle`의 `rootProject.name`과 `src/main/webapp/WEB-INF/web.xml`·`gradle/wrapper/gradle-wrapper.jar`로 판정합니다.
- **운영체제:** Windows 로컬 디스크의 작업트리만 다룹니다. 원격·WSL 작업공간은 플러그인에서 실행하지 않습니다.
- **DB:** 허용 목록은 Oracle SID 형식 접속만 지원합니다.
