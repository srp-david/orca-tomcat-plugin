# orca-tomcat-runner

IntelliJ 없이 ERP 작업트리마다 따로 격리한 로컬 Tomcat 7을 빌드·기동·확인·중지하는 CLI와, 그 CLI를 Orca에서 다루는 로컬 dev 플러그인입니다.

## 무엇을 해 주나

- **작업트리별 격리 Tomcat:** 작업트리마다 `CATALINA_BASE`를 따로 만들고, Gradle 증분 빌드 결과와 webapp을 그 안에 복사해 Tomcat 7을 띄웁니다. 여러 작업트리를 동시에 띄워도 포트·로그·세션·WebSquare 홈이 섞이지 않습니다.
- **원본 작업트리 무오염:** 원본 ERP 저장소의 추적 파일과 `META-INF/context.xml`은 건드리지 않습니다. Tomcat은 복사본만 봅니다.
- **DEV DB만 허용:** 기동 전에 DB 접속 설정을 허용 목록과 대조해, 운영 DB나 판정할 수 없는 접속이 있으면 JVM을 띄우지 않습니다. 운영 데이터 조회 확인이 꼭 필요할 때만 플러그인 설정의 운영 접속으로 패널에서 두 번 확인하고 띄울 수 있습니다([운영 DB 조회 모드](#운영-db-조회-모드)).
- **두 가지 쓰는 법:** 독립 CLI 런처 `orca-tomcat-runner`(1안, Node.js 24, 외부 런타임 의존성 0)와 Orca 로컬 dev 플러그인 `tomcat-runner`(3안)입니다. 플러그인은 CLI를 호출하는 얇은 UI입니다.

![원본 작업트리, DB 가드, 인스턴스 폴더, Tomcat JVM의 관계](docs/images/instance-layout.svg)

Tomcat 설치본(`CATALINA_HOME`)은 모든 인스턴스가 함께 쓰고, `CATALINA_BASE`는 `~/.orca-tomcat-runner/instances/<워크트리 해시 12자>/`에 작업트리마다 하나씩 둡니다. DB 접속 설정은 DB 가드를 통과한 것만 인스턴스에 들어갑니다.

## 빠른 시작

Windows 기준입니다. Node.js 24 이상, JDK 8(Tomcat 실행), JDK 17(Gradle 실행), Tomcat 7 설치본, WebSquare 홈 폴더가 필요합니다. Orca 플러그인으로 쓰는 팀원은 [팀원 처음 설정](#팀원-처음-설정)부터 보세요. 아래는 CLI만 쓰는 순서입니다.

1. **설정 준비:** 팀에서 받은 `allowed-dev-databases.json`을 `~/.orca-tomcat-runner/`에 넣습니다. 경로가 자동으로 잡히지 않으면 `config.json`에 경로를 적습니다([설정](#설정)).
2. **점검:** 대상 작업트리에서 경로·허용 목록·DB 접속을 점검합니다. Tomcat은 띄우지 않습니다.

   ```text
   node <이 저장소>/bin/orca-tomcat-runner.mjs doctor --workspace <erp-gg 작업트리>
   ```

3. **기동:** 빌드·복사·기동·준비 확인까지 한 번에 합니다. 끝나면 `http://127.0.0.1:<포트>/hypertexERP/` 주소를 알려 줍니다.

   ```text
   node <이 저장소>/bin/orca-tomcat-runner.mjs start --workspace <erp-gg 작업트리>
   ```

4. **확인·중지:** `status`로 상태를 보고, `stop`으로 끕니다.

Node는 `node_modules` 아래의 TypeScript를 실행하지 않으므로 전역 설치 대신 이 저장소의 절대 경로로 실행합니다. 에이전트 도구에서 띄울 때는 먼저 [Windows Job Object와 `--foreground`](#windows-job-object와---foreground)를 읽어 주세요.

## 팀원 처음 설정

Orca 플러그인으로 쓰는 팀원 기준입니다. JSON을 손으로 만들 필요는 없습니다.

1. **플러그인 설치:** 이 저장소를 받아 Orca에서 `plugin/`을 로컬 dev 플러그인으로 불러옵니다.
2. **팀에서 받은 설정 넣기:**
   - 팀에서 받은 `context.xml`을 `erp-gg` **메인 checkout**의 `src/main/webapp/META-INF/context.xml`에 넣습니다.
   - 개발 DB 허용 목록은 둘 중 하나로 넣습니다. 팀에서 받은 `allowed-dev-databases.json`을 `~/.orca-tomcat-runner/`에 넣거나, Orca 설정의 Tomcat Runner 플러그인 설정 "개발 DB 허용 목록"에 `이름=host:port:SID`를 한 줄에 하나씩 입력합니다. 둘 다 있으면 설정 입력을 씁니다. 패널에서는 이 목록을 고칠 수 없습니다.
3. **경로는 안 잡힐 때만 지정:** 패널의 "실행 환경" 칸이 경로마다 값과 출처를 보여 줍니다. "플러그인 설정에서 지정" 안내가 뜬 경로만 Orca 설정의 Tomcat Runner 플러그인 설정에 절대 경로로 넣습니다. WebSquare 홈은 자동 탐지하지 않으므로 보통 지정해야 합니다.

`erp-gg`의 `.worktreeinclude`가 Orca로 새 작업트리를 만들 때 메인 checkout의 `context.xml`을 복사해 줍니다. **이 복사는 Orca로 만든 작업트리에서만 일어납니다.** IntelliJ나 `git worktree`로 만든 작업트리에는 `context.xml`을 직접 넣어야 합니다. 런처는 다른 checkout의 `context.xml`을 대신 쓰지 않습니다.

## 명령

```text
node bin/orca-tomcat-runner.mjs <명령> [옵션]

doctor   [--workspace <dir>] [--json]
start    [--workspace <dir>] [--port <n>] [--debug [port]] [--no-build] [--allow-prod] [--instance <uuid|none>]
         [--context-xml <file>] [--timeout <sec>] [--foreground] [--json]
stop     [--workspace <dir> | --id <hash>] [--force] [--timeout <sec>] [--json]
restart  [--workspace <dir>] [--no-build] [--allow-prod] [--instance <uuid>] [--json]
status   [--workspace <dir> | --all] [--json]
sync     [--workspace <dir>] [--json]
remove   --id <hash> [--instance <uuid>] [--json]
```

| 명령 | 하는 일 |
|---|---|
| `doctor` | 작업트리 종류, 경로 4개(값·출처·통과), 개발 DB 허용 목록(출처·건수·가린 요약), `context.xml`, DB 가드를 점검합니다. Tomcat은 띄우지 않습니다. |
| `start` | 빌드하고 인스턴스 폴더에 복사한 뒤 Tomcat을 띄우고 준비될 때까지 기다립니다. |
| `stop` | 소유권을 확인한 뒤 Tomcat을 정상 종료합니다. `--id`로 워크트리가 지워진 인스턴스도 끌 수 있습니다. |
| `restart` | 끄고 다시 `start`합니다. |
| `status` | 현재 작업트리, 또는 `--all`로 모든 인스턴스의 상태를 보여 줍니다. |
| `sync` | 인스턴스 폴더에 화면·JSP·쿼리 같은 webapp 파일만 다시 맞춥니다. JVM은 그대로 둡니다. |
| `remove` | 작업트리가 지워지고 Tomcat이 중지된 인스턴스의 폴더 하나를 지웁니다([삭제된 작업트리 인스턴스 정리](#삭제된-작업트리-인스턴스-정리)). |

- `--workspace`를 생략하면 현재 폴더를 씁니다.
- `start`는 빌드 300초와 준비 확인 120초(`--timeout`으로 변경)를 따로 잽니다. `--no-build`면 빌드를 건너뜁니다.
- `--port`를 주지 않으면 HTTP 포트를 자동으로 고릅니다. 직전에 쓰던 포트가 비어 있으면 다시 씁니다. `--debug`는 JDWP를 켜고, 포트를 생략하면 자동으로 고릅니다.
- `--context-xml`로 작업트리 밖의 `context.xml`을 명시할 수 있습니다. 명시하지 않으면 작업트리의 `src/main/webapp/META-INF/context.xml`만 씁니다.
- `--json`은 stdout에 문서 하나만 내고 진행 문구는 stderr로 보냅니다. 종료 코드는 성공 0, 실패 1, 인자 오류 2입니다.
- `--db-lists`(이전 플러그인은 `--split-settings`)는 Orca 플러그인이 `doctor`·`start`·`restart`·`sync`에 붙이는 호환 표시입니다. 동작은 바뀌지 않으므로 터미널에서는 쓸 필요가 없습니다.
- `--instance`는 플러그인이 `restart`(확인한 인스턴스 UUID), 운영 `start`(확인 때 본 기록의 UUID, 없었으면 `none`), `remove`(정리를 확인한 인스턴스 UUID)에 붙여, 잠금 안의 기록이 그대로일 때만 실행하게 합니다. 바뀌었거나 재시작할 인스턴스가 그사이 이미 중지됐으면 끄거나 띄우거나 지우기 전에 `INSTANCE_CHANGED`로 멈춥니다.
- `--allow-prod`는 패널에서 운영 기동을 확인했을 때 플러그인이 붙입니다. 운영 접속은 플러그인만 넘기므로 터미널에서 이 인자만 주면 `CONFIG_MISSING`으로 멈춥니다([운영 DB 조회 모드](#운영-db-조회-모드)).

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

## 삭제된 작업트리 인스턴스 정리

작업트리를 지워도 인스턴스 폴더(`~/.orca-tomcat-runner/instances/<id>/`, 보통 200~270MB)는 남습니다. 자동으로는 지우지 않고, 패널의 **정리** 버튼이나 `remove` 명령으로 하나씩 지웁니다.

- **정리 대상:** 작업트리 폴더가 없고(패널의 "워크트리 없음") Tomcat이 중지된 인스턴스만입니다. 패널은 상태가 `stopped`·`stale`·`failed`이고 기록된 JVM이 살아 있지 않으며 바뀌는 중이 아닌 기록을 정리 대상으로 봅니다. 실행 중이거나, 뜨는 중이거나, 확인 불가(`unknown`)이거나, 작업트리가 있는 인스턴스는 정리 대상이 아닙니다.
- **표시:** 정리 대상 행에 "정리 대상" 배지와 폴더 용량이, 패널 위쪽에 정리 대상 개수와 합계 용량이 나옵니다. 용량은 worker가 정리 대상 폴더만 링크(정션 포함)를 따라가지 않고 재며, 기록(UUID·갱신 시각)이 바뀔 때까지 다시 재지 않습니다. 재는 동안에는 "용량 확인 중"으로, `OTR_HOME`·`instances`·인스턴스 폴더가 링크이거나 폴더 안의 항목을 하나라도 읽지 못하면(재는 사이 사라진 항목은 빼고 잼) "용량 확인 불가"로 보이고, 둘 다 합계에서 빠졌다고 밝힙니다. 확인 상자는 목록의 최신 용량을 보입니다. CLI `status`에는 용량을 싣지 않습니다.
- **버튼 동작:** 행의 **정리**를 누르면 worker가 정리 대상인지 다시 확인하고 확인 토큰을 누른 그 패널에만 보냅니다(`runner.removeArmed`, 패널 지정). 패널 안에 대상 이름·용량·작업트리 경로가 든 확인 상자가 뜨고, **폴더 지우기**를 누른 뒤 3초 안에 **정말 지우기**를 한 번 더 눌러야 지웁니다. 브라우저 확인 창은 쓰지 않습니다. 토큰은 받은 그 패널에서 60초 안에 한 번만 쓸 수 있고, 토큰 없이 또는 다른 패널에서 `runner.remove`를 부르면 CLI를 띄우지 않습니다. 결과(지운 대상과 용량, 또는 거절 이유와 오류 코드)는 패널에 알림으로 남습니다.
- **지우는 것:** 그 인스턴스 폴더 하나(배포 사본 `app/`, Tomcat 설정 `conf/`, 로그 `logs/`, `state.json` 등)만 지웁니다. 작업트리, 다른 인스턴스, `OTR_HOME`의 설정 파일(`config.json`·`allowed-dev-databases.json`·지문 파일)은 건드리지 않습니다. 지운 폴더는 되돌릴 수 없으므로, 남겨야 할 로그가 있으면 먼저 옮기세요.
- **CLI가 잠금 안에서 다시 보는 것:** `remove`는 인스턴스 잠금을 잡은 뒤(다른 명령이 쥐고 있으면 10초까지 기다림) 아래를 다시 확인하고, 하나라도 어긋나면 아무것도 지우지 않고 오류로 끝납니다. 잠금을 잡을 때 인스턴스 폴더를 새로 만들지 않으므로, 앞선 정리가 이미 지웠으면 `INSTANCE_NOT_FOUND`로 끝나고 빈 폴더를 남기지 않습니다.
  - `--instance`를 줬으면 기록의 UUID가 같은지(`INSTANCE_CHANGED`). 확인한 뒤 다시 기동된 경우입니다.
  - 기록된 작업트리 경로가 없는지(`WORKSPACE_PRESENT`). 상대 경로이거나 권한 오류로 확인하지 못해도 남아 있는 것으로 봅니다.
  - 이 인스턴스의 JVM이 없는지(`ALREADY_RUNNING`, 프로세스를 조회하지 못하거나 기록된 PID의 소유를 확인하지 못하면 `OWNERSHIP_UNKNOWN`). 기록의 상태·PID와 상관없이 매번 프로세스를 조회해, 이 기동의 `-Dotr.instance`를 단 `java.exe`가 있으면(PID를 기록하기 전에 뜬 JVM 포함) 지우지 않습니다. 명령행을 읽을 수 없는 `java.exe`(다른 계정으로 뜬 Java 등)가 하나라도 있으면 이 기동의 JVM이 아니라고 말할 수 없어 지우지 않습니다(`OWNERSHIP_UNKNOWN`). 기록된 PID를 다른 프로그램이 다시 쓰고 있을 뿐이면 이 인스턴스의 JVM은 끝난 것으로 봅니다.
  - 대상이 `OTR_HOME/instances/` 바로 아래의 그 폴더인지(`UNSAFE_PATH`). `OTR_HOME`·`instances`·인스턴스 폴더가 링크(정션 포함)이거나, 실제 경로가 그 자리를 벗어나거나, `state.json`에 기록된 인스턴스 폴더와 다르면 거절합니다. 이 경로 확인은 잠금 파일을 만들기 전에도 한 번 합니다.
- **지우는 방법:** 먼저 폴더를 같은 `instances/` 안의 숨은 이름(`.removing-<id>-<uuid>`)으로 옮깁니다. 다른 프로그램이 폴더 안의 파일을 열고 있어 옮기지 못하면 하나도 지우지 않고 `REMOVE_FAILED`로 끝납니다. 옮기려고 다시 시도할 때마다 작업트리와 경로 조건을 먼저 다시 보고, 옮긴 직후 작업트리가 다시 생겼으면 지우지 않고 제자리로 되돌린 뒤, 그 뒤에 작업트리가 다시 사라져도 그 정리는 취소합니다(`WORKSPACE_PRESENT`). 옮긴 뒤에는 폴더 안의 링크(정션 포함)를 따라 들어가지 않고 링크 자체만 지우며, 읽기 전용 파일은 쓰기를 허용한 뒤 지웁니다. 중간에 실패하면 `REMOVE_FAILED`와 함께 남은 숨은 폴더 경로를 알리므로 그 폴더는 직접 지우세요. 패널과 `status`는 숨은 폴더를 인스턴스로 보지 않습니다.
- **운영 DB 모드 인스턴스:** 운영으로 떴던 기록(`dbMode: "prod"`)도 조건이 맞으면 정리 대상입니다. 확인 상자에 운영 기록이라는 안내가 나오고, 폴더 안에 남은 운영 접속 설정(`conf/Catalina/localhost/hypertexERP.xml`)과 운영으로 뜬 동안의 로그도 함께 지워집니다.
- **주의:** 작업트리가 빠진 외장·네트워크 드라이브에 있으면 그 드라이브가 연결되지 않은 동안 "없음"으로 보여 정리 대상이 될 수 있습니다. 지워지는 것은 인스턴스 사본뿐이고 다음 `start`가 다시 만들지만, 드라이브를 연결한 뒤 정리하세요.

```text
node <이 저장소>/bin/orca-tomcat-runner.mjs remove --id <hash> [--instance <uuid>]
```

## 설정

설정은 성격에 따라 세 곳에 나눠 둡니다. 실제 값은 이 저장소에 넣지 않습니다. 아래 폴더는 모두 `~/.orca-tomcat-runner/`(`OTR_HOME`으로 변경) 기준입니다.

| 설정 | 성격 | 두는 곳 |
|---|---|---|
| 경로 4개 | 사람·PC마다 다름 | 플러그인 설정 화면. CLI만 쓰면 `config.json`. 비우면 자동 탐지 |
| 개발 DB 허용 목록 | 팀 공용. 개인이 고치지 않음 | 플러그인 설정 화면, 또는 팀이 `context.xml`과 함께 나눠 주는 `allowed-dev-databases.json` |
| 운영 DB 접속 | 운영 조회 확인용. 쓰지 않으면 비워 둠 | 플러그인 설정 화면에만(이름·호스트·계정·비밀번호, 평문 저장). 파일에는 두지 않습니다 |
| `context.xml` | 팀 공용. 저장소에 없음 | 작업트리의 `src/main/webapp/META-INF/context.xml` |

### 경로

| 키 | 뜻 | 자동 탐지 위치 |
|---|---|---|
| `tomcatHome` | 함께 쓰는 Tomcat 7 설치본(`CATALINA_HOME`). `bin/bootstrap.jar`·`bin/tomcat-juli.jar`가 있어야 합니다. | `C:\Program Files\Apache Software Foundation\Tomcat 7.*` |
| `jdk8Home` | Tomcat JVM을 띄울 JDK 8(`bin/java.exe`). | `C:\Program Files\Java\jdk1.8*` |
| `gradleJdkHome` | Gradle wrapper를 실행할 JDK 17(`bin/java.exe`). | `~/.jdks/*17*`, `C:\Program Files\Eclipse Adoptium\jdk-17*`, `C:\Program Files\Java\jdk-17*` (폴더에 `release`가 있으면 `JAVA_VERSION`이 17인 것만) |
| `websquareHome` | 원본 WebSquare 홈(`config/websquare.xml` 필요). `config/`·`license/`를 인스턴스마다 복사해 씁니다. | 탐지하지 않음 |

경로마다 아래 순서로 정합니다.

1. **플러그인 설정:** worker가 `OTR_TOMCAT_HOME`·`OTR_JDK8_HOME`·`OTR_GRADLE_JDK_HOME`·`OTR_WEBSQUARE_HOME` 자식 환경 변수로 CLI에 넘깁니다. 빈 값은 설정하지 않은 것입니다. 터미널에서 CLI를 쓸 때 같은 변수를 직접 줘도 됩니다.
2. **`config.json`:** 같은 이름의 키. 키가 없거나 빈 문자열일 때만 설정하지 않은 것으로 봅니다(`null` 같은 다른 값은 실패). `config.json`이 깨져 읽을 수 없으면 탐지로 넘어가지 않고 실패합니다.
3. **자동 탐지:** 위 위치에서 필수 파일이 있는 폴더를 찾습니다. 정션·디렉터리 링크도 후보로 보고, 같은 설치를 가리키는 별칭은 하나로 칩니다. JDK 17은 `release`가 없으면 이름만으로, 있으면 `JAVA_VERSION`의 주 버전(`17.0.9`·`17-ea`는 17)으로 가립니다. `release`가 있는데 버전을 읽지 못하면 후보가 하나여도 고르지 않습니다.

- 앞 순서에 값이 있으면 그 값이 틀려도 다음 순서로 넘어가지 않고 실패합니다. 잘못 넣은 경로 대신 다른 JDK·Tomcat이 조용히 쓰이지 않게 하려는 것입니다.
- 자동 탐지 후보가 둘 이상이면 고르지 않습니다. `doctor`와 패널이 후보를 보여 주고, 설정에서 지정하라고 안내합니다.
- 경로를 정하지 못하면 `start`·`restart`는 `CONFIG_MISSING`(찾지 못함·후보 여럿) 또는 `CONFIG_INVALID`(값이 틀림)로 멈춥니다. 경로는 모두 절대 경로여야 합니다.

### 개발 DB 허용 목록

아래 순서에서 처음 값이 있는 곳 하나만 씁니다.

1. **플러그인 설정 "개발 DB 허용 목록":** worker가 `OTR_DEV_DATABASES` 자식 환경 변수로 CLI에 넘깁니다. 빈 줄과 `#` 주석 줄만 있으면 비운 것으로 봅니다.
2. **팀 파일 `allowed-dev-databases.json`**
3. **`config.json`의 `allowedDevDatabases`** (이전 설정과의 호환)

설정 화면에는 한 줄에 하나씩 적습니다.

```text
# 이름=host:port:SID
erp-gg-dev-oracle=<DEV 호스트>:1521:<DEV SID>
```

팀 파일 형식은 아래와 같습니다.

```json
{
  "schemaVersion": 1,
  "allowedDevDatabases": [
    { "name": "erp-gg-dev-oracle", "type": "oracle", "host": "<DEV 호스트>", "port": 1521, "sid": "<DEV SID>" }
  ]
}
```

- 위 순서에서 쓰지 않은 아래쪽 목록이 있으면 무시하고, `doctor`와 패널이 그쪽을 지우라고 경고합니다.
- 어디에도 없으면 `CONFIG_MISSING`, 비었거나 형식이 틀리면 `CONFIG_INVALID`로 기동을 막습니다. 설정 입력에 틀린 줄이 하나라도 있으면 몇 번째 줄인지 알려 주고 막습니다. 틀린 목록 대신 다른 쪽 목록으로 넘어가지 않습니다. 파일 항목은 있는데 읽지 못하는 경우(연결이 끊긴 링크, 폴더, 권한)도 없는 파일로 보지 않고 막습니다.
- `config.json`이 깨져 있으면 다른 목록이 있어도 기동을 막습니다. 이때도 `doctor`는 실패 응답에 읽을 수 있는 경로·허용 목록 점검을 싣습니다.
- 지금은 `oracle`만 지원합니다. `doctor`는 출처(플러그인 설정·파일 이름), 항목 수, `이름 DEV ***:포트/sid`처럼 호스트를 가린 요약만 보여 줍니다.

### `config.json` (CLI만 쓸 때, 선택)

CLI만 쓰는 사람은 예전처럼 `config.json` 하나로 경로와 허용 목록을 모두 둘 수 있습니다. 파일이 없어도 됩니다.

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

## 운영 DB 조회 모드

운영 데이터가 화면에서 조회되는지 확인해야 할 때만 쓰는 모드입니다. **앱은 읽기 전용이 아닙니다.** 운영 DB로 띄운 화면에서 저장·삭제하거나 로그인하면 운영 데이터가 실제로 바뀝니다. 조회를 확인했으면 바로 중지하세요.

1. Orca 설정의 Tomcat Runner 플러그인 설정 "운영 DB 접속 (조회 확인용)"에 운영 접속을 한 줄에 하나씩 20건 이하로 적습니다. 운영 접속은 이 설정에만 둡니다. CLI는 파일에서 운영 항목을 읽지 않습니다.

   ```text
   # JNDI이름=host:port:SID|계정|비밀번호
   HYPERTEXERP=<운영 호스트>:1521:<운영 SID>|<계정>|<비밀번호>
   FACTORY=<운영 호스트>:1521:<운영 SID>|<계정>|<비밀번호>
   ```

   - 이름은 작업트리 `context.xml`의 Resource 이름과 같아야 하고, 그 파일의 Resource마다 한 줄씩 모두 있어야 합니다. 비밀번호는 마지막 `|` 뒤부터 줄 끝까지(`|`·공백 포함, 끝 공백도 그대로)입니다.
   - **비밀번호는 이 PC에 평문으로 저장되고 설정 화면에 그대로 보입니다.** Orca 플러그인 설정에는 비밀번호를 가리는 입력 칸이 없습니다. 확인이 끝나면 비워 두세요.
2. 작업트리 `context.xml`은 늘 개발용 그대로 둡니다. 바꿔 넣지 않습니다.
3. 패널에서 **운영 DB로 기동**을 누르면 대상이 `HYPERTEXERP PROD ***:포트/sid`처럼 호스트·계정·비밀번호 없이 한 줄씩 나옵니다. 60초 안에 **운영 DB로 기동 확인**을 한 번 더 눌러야 기동합니다. 브라우저 확인 창은 쓰지 않습니다.

- **운영 접속 설정은 기동할 때 만듭니다.** 확인한 운영 `start`·`restart`에서만 CLI가 작업트리의 개발용 `context.xml`을 틀로 삼아, 이름이 같은 Resource의 `url`·`username`·`password`만 설정의 운영 값으로 바꾼 설정을 메모리에서 만들고, 그 결과를 DB 가드로 다시 검사한 뒤 인스턴스 폴더의 Tomcat 설정(`conf/Catalina/localhost/hypertexERP.xml`)에 씁니다. 작업트리 파일은 바뀌지 않습니다.
- **인스턴스 폴더의 Tomcat 설정에는 운영 접속 정보(계정·비밀번호 포함)가 들어갑니다.** 기록의 모드와 상관없이 중지할 때, 기동이 실패해 JVM이 남지 않았을 때, 포그라운드(`--foreground`)로 띄운 JVM이 스스로 끝났을 때 이 파일을 지웁니다. 다음 기동은 빌드 전에 이전 파일부터 지우고 작업트리의 개발 `context.xml`로 다시 만듭니다. 운영으로 띄운 채 오래 두지 마세요.
  - 패널의 운영 기동은 분리 실행이라, JVM이 중지 없이 스스로 끝나면 이 파일이 다음 중지나 기동 전까지 남습니다. 패널에 **운영 기록 정리**가 보이면 눌러 지우세요(`stop`과 같습니다).
- **허용 조건:** 운영 접속은 설정의 운영 항목(`OTR_PROD_DATABASES`)과 이번 실행의 `--allow-prod`가 둘 다 있어야 만듭니다. 목록 없이 인자만 있으면 `CONFIG_MISSING`이고, 인자 없이 목록만 있으면 작업트리의 개발 접속 그대로 검사합니다(작업트리 `context.xml`이 운영을 가리키면 `PROD_DB_BLOCKED`). 플러그인은 패널에서 확인한 `start`·`restart` 한 번에만 둘을 함께 넘기고, 다른 명령과 팔레트 명령, Gradle·Tomcat 자식 프로세스에는 운영 값을 넘기지 않습니다.
- **섞이면 막습니다.** 운영 값이 없는 Resource가 `context.xml`에 남으면, 또는 `sfw_conf.xml`에 개발 접속이 남으면 개발·운영 혼합이라 `MIXED_DB_BLOCKED`로 막습니다. 어느 데이터를 확인했는지 화면만으로 구분할 수 없기 때문입니다.
- **작업트리가 운영을 가리키면 막습니다.** `doctor`·일반 `start`·`sync` 모두 작업트리 `context.xml`과 `sfw_conf.xml`을 검사합니다. `sync`는 지금 작업트리 기본 위치의 `context.xml`과, 지난 기동에 `--context-xml`로 지정한 파일이 있으면 그 파일까지 검사하고, 검사한 그 `sfw_conf.xml`만 복사합니다. 운영 항목 원문 대신 항목별 지문(소문자 `host:port:sid`의 SHA-256)으로 판정합니다. 플러그인은 모든 DB 정책 명령에 지문을 `OTR_PROD_FINGERPRINTS`로 넘기고, 설정을 읽거나 바꿀 때마다 `~/.orca-tomcat-runner/prod-fingerprints.json`에도 남깁니다. CLI는 둘을 합쳐 보므로, 에이전트가 CLI를 직접 불러도 개발 목록(설정·팀 파일·`config.json` 어디든)이나 작업트리 `context.xml`에 섞인 운영 DB는 `PROD_DB_BLOCKED`로 막힙니다. 지문은 운영 허용의 근거가 되지 않습니다.
  - 운영 항목 형식이 틀리면 지문 파일에 그렇게 남아 CLI가 DB 접속을 판정하지 않고(`CONFIG_INVALID`), 플러그인도 기동·재시작·동기화를 보내지 않습니다.
  - 플러그인은 지문을 바꾸기 전에 갱신 중 표시(`prod-fingerprints.pending`)를 따로 만들고, 바꾼 뒤에만 지웁니다. 표시가 남아 있으면 CLI는 DB 접속을 판정하지 않습니다(`CONFIG_INVALID`). 다른 프로그램이 지문 파일을 열어 두어 바꾸지 못해도 이전 지문을 믿지 않습니다.
  - 지문 파일을 쓰지 못하면(폴더 권한, 링크된 `OTR_HOME`, 다른 프로그램이 연 파일 등) 몇 번 다시 한 뒤, 플러그인은 그 설정으로 DB 정책 명령을 보내지 않고 이유를 알립니다. 그리고 지문 파일도 그 자리에 덮어써 `invalid`로 표시해 보고, 게시될 때까지 30초마다 다시 씁니다. Orca가 열려 있으면 권한이 돌아온 뒤 설정을 다시 저장하지 않아도, 첫 재게시가 **성공한 때** 맞춰집니다. 갱신 중 표시를 만들지 못하고 기존 지문 파일의 `invalid` 덮어쓰기도 실패한 경우에만 이전 지문이 유효하게 남습니다. 그 경우는 아래 "에이전트와 운영 모드"의 남은 위험을 보세요.
  - 플러그인을 쓰지 않는 사람에게는 지문 파일이 없고 개발 목록대로 판정합니다.
- **확인한 그대로만 실행합니다.** 확인 토큰은 발급할 때의 운영 항목과 인스턴스 기록에 묶입니다. 실행 직전까지 설정의 운영 항목이 바뀌면 `PROD_LIST_CHANGED`로, 확인 뒤 다른 기동이 기록을 남기면 worker는 `PROD_UNCONFIRMED`로, CLI는 잠금 안에서 `--instance`로 대조해 `INSTANCE_CHANGED`로 멈춥니다. 재시작할 인스턴스가 바뀌거나 먼저 중지돼도 `INSTANCE_CHANGED`입니다. 확인 화면은 1단계를 누른 그 패널에만 뜹니다.
- 운영으로 뜬 인스턴스는 `state.json`에 `dbMode: "prod"`로 기록되고, `status`에는 "운영 DB 조회 모드" 줄이, 패널에는 빨간 "운영 DB" 배지가, 상태바에는 `포트 · 운영 DB`가 나옵니다. 기동에 실패해 JVM이 남지 않으면 운영 표시를 지웁니다.
- 작업트리를 지운 운영 기록도 중지돼 있으면 정리 대상이고, 정리하면 폴더 안에 남은 운영 접속 설정과 로그도 함께 지워집니다([삭제된 작업트리 인스턴스 정리](#삭제된-작업트리-인스턴스-정리)).
- 운영 인스턴스에는 `sync`와 운영 허용 없는 `restart`를 `PROD_MODE_REQUIRED`로 막습니다. 다시 띄우려면 패널의 **운영 DB로 재시작**을 같은 두 단계로 확인합니다. `stop`은 언제나 됩니다. JVM이 없는데 운영 표시가 남은 기록은 패널의 **운영 기록 정리**로 새로 띄우지 않고 정리합니다.
- **출력에는 운영 값을 싣지 않습니다.** 가리는 값은 알려진 DB 호스트(개발·운영 목록)와 운영 계정·비밀번호이고, 규칙은 셋입니다(owner 결정 2026-12-08).
  1. 운영 계정·비밀번호는 글자 일부로 들어 있어도, 다른 변형·절단보다 먼저 가립니다. 공백·탭이 든 비밀번호도 통째로 가려집니다.
  2. DB 호스트는 단어 경계 단위로만 가립니다. 다른 단어에 붙은 경우(`hypertexERP` 안의 `erp` 등)는 가리지 않습니다(아래 남은 위험).
  3. DB 요약의 이름·SID 칸(운영 확인 목록 포함)은 알려진 호스트나 운영 계정·비밀번호가 글자 일부로라도 들어 있으면 그 칸을 통째로 가립니다. 모드·포트는 남깁니다.

  가리는 곳은 두 관문입니다.
  - **CLI(`src/redact.ts`의 `redact`):** CLI 출력(JSON·진행 메시지), CLI가 내는 오류와 `state.json`의 `lastError`, 로그 발췌가 지납니다. 로그 발췌는 가린 뒤에 다듬습니다. CLI는 그 실행이 받은 값만 압니다. 일반 명령에는 운영 원문을 넘기지 않으므로, 이때 CLI가 아는 운영 쪽 값은 개발 목록에도 있는 호스트뿐입니다.
  - **플러그인 worker(`plugin/src/output-mask.ts`):** 패널 이벤트·요청 응답, 팔레트 명령 결과, 상태바, worker 로그가 지납니다. worker는 개발·운영 설정과 팀 파일을 모두 알므로, CLI가 모르는 운영 계정명이 개발 목록 이름에 섞여 있어도 화면에는 남지 않습니다. 표시용 원본을 먼저 가린 뒤 제어 문자 정리·길이 제한·전송량 계산을 합니다. 패널이 되돌려 보내는 식별자(작업트리 키·인스턴스 ID·UUID·토큰)와 상태 값은 가리지 않고, 표시 URL은 러너가 만든 정규 URL(`http://127.0.0.1:그 인스턴스 포트/hypertexERP/`)일 때만 그대로 둡니다.
  - 오류·로그 같은 자유 문자열은 원래 문자열 전체에 1·2번 규칙을 적용합니다. DB 요약 대상(`DEV ***:포트/SID`)은 모드·포트를 검증한 뒤 SID 칸만 3번 규칙으로 보고 다시 조립하므로, 호스트가 `dev`여도 모드 표시가 남고 포트가 사라지지 않습니다. 이름 칸이 가려졌으면 패널은 "(이름 숨김)"으로 보입니다. 로컬 주소(`127.0.0.1`·`localhost`)는 가리지 않습니다.
  - `state.json`의 경로 필드(작업트리·인스턴스·로그 경로)는 중지·재시작이 그 값으로 동작하므로 가리지 않습니다(아래 남은 위험).

   운영 값은 Gradle·Tomcat과 소유권 점검용 PowerShell 등 CLI가 띄우는 자식 프로세스에 넘기지 않습니다. 인스턴스 폴더의 Tomcat·Gradle 로그 파일은 원본 그대로이므로, 운영으로 띄운 동안 앱이 접속 정보를 로그에 쓰면 그대로 남습니다. 로그를 밖으로 옮기거나 붙여 넣지 마세요.

### 에이전트와 운영 모드 (owner 결정 2026-12-08)

- **에이전트가 평소처럼 쓰면 운영으로 켜지지 않습니다.** CLI를 직접 부르면 운영 항목이 없어 `--allow-prod`를 줘도 `CONFIG_MISSING`입니다. 확인 토큰은 worker가 열린 패널에만 보내고 요청 응답에는 싣지 않으므로, 패널 요청을 흉내 내는 `orca plugin dev request`로 `runner.armProd`를 불러도 토큰을 받지 못합니다.
- **같은 Windows 계정 안의 의도적 우회는 보호 범위 밖입니다.** 운영 값을 직접 적어 `OTR_PROD_DATABASES`와 `--allow-prod`를 함께 주거나, 패널 개발자 도구로 토큰을 읽는 경우가 그렇습니다. 같은 계정 안에서는 사람의 확인을 증명할 방법이 없어, owner가 이 한계를 받아들이기로 정했습니다. 이 모드는 실수와 평소 자동화를 막는 장치이고, 같은 계정 안의 권한 경계가 아닙니다.
- **남은 위험: 지문 파일이 늦게 맞춰지는 구간(owner 결정 2026-12-08).** 다음 조건이 모두 겹치면 CLI를 직접 부른 실행이 이전 운영 지문으로 판정합니다. 그래서 팀 개발 목록에 섞인 새 운영 대상을 DEV로 볼 수 있습니다.
  1. `~/.orca-tomcat-runner`에 갱신 중 표시를 만들 수 없고 기존 지문 파일도 덮어쓸 수 없는 동안(상위 폴더에서 상속된 권한 등) 플러그인 설정의 운영 항목을 바꿉니다. 새 파일 생성만 막히고 기존 파일 덮어쓰기는 되면 `invalid` 표시가 남아 CLI가 판정을 멈추므로 이 조건에 해당하지 않습니다.
  2. Orca를 닫은 채로 폴더 권한이 돌아옵니다.
  3. Orca를 다시 열기 전에 CLI를 직접 부릅니다.

  폴더에 쓸 수 없는 동안에는 CLI도 기동 잠금을 만들지 못해 `start`가 JVM을 띄우기 전에 멈춥니다. owner가 이 구간을 받아들이기로 했습니다.

  Orca가 열려 있는 경우에도, 1번 조건 아래 운영 항목을 바꾼 뒤 폴더 권한이 돌아오고 플러그인의 재게시가 처음 성공하기 전(30초 간격으로 다시 시도하며, 쓰기가 또 실패하거나 타이머가 늦으면 더 걸립니다)에 CLI를 직접 부르면 같은 판정이 일어납니다. owner가 이 구간도 같은 남은 위험으로 받아들였습니다. 권한 문제를 고쳤으면 Orca를 열어 두고, 패널의 DB 사전 진단에서 "운영 DB 지문 파일을 쓰지 못해…" 안내가 사라진 것을 확인한 뒤 CLI를 쓰세요. 지문 파일의 수정 시각만으로는 알 수 없습니다. 실패할 때도 `invalid` 표시를 쓰며 시각이 바뀌기 때문입니다.
- **남은 위험: `state.json`의 경로에 남는 값(owner 결정 2026-12-08).** 운영 계정명이나 알려진 DB 호스트가 Windows 사용자 폴더 이름이나 작업트리 이름의 일부와 같으면, `state.json`의 작업트리·인스턴스·로그 경로에 그 글자가 그대로 남습니다. 디스크의 경로는 중지·재시작·패널 대조에 실제 값이 필요해 가리지 않습니다. 패널 화면은 worker가 가리지만, CLI는 그 호출이 아는 값만 가리므로 운영 원문을 받지 않는 일반 `status` 등의 CLI 출력에는 운영 설정에만 있는 계정명이 경로 안에 보일 수 있습니다. owner가 이 경우를 받아들이기로 했습니다. 운영 계정명을 사용자 폴더·작업트리 이름과 다르게 두세요.
- **남은 위험: 다른 단어에 붙은 호스트(owner 결정 2026-12-08).** 오류·로그 같은 자유 문장에서는 DB 호스트를 단어 경계 단위로만 가립니다. 호스트 이름이 다른 글자와 붙어 한 단어를 이루면(예: 호스트 `db01`이 `db01-dept`나 `mydb01`처럼 쓰인 경우) 그 문장에서는 가려지지 않습니다. 정상 URL(`hypertexERP`) 같은 일반 단어를 지키려고 owner가 이 경우를 받아들였습니다. DB 요약의 이름·SID 칸은 이 경우에도 칸째 가립니다. 운영 계정·비밀번호는 이 예외 없이 글자 일부로도 가립니다.
- **남은 위험: doctor 실행 중 팀 허용 목록 교체(owner 결정 2026-12-08).** CLI는 시작할 때 허용 목록 파일을 읽어 가릴 호스트를 정하고, 명령이 설정을 다시 읽습니다. 그 사이에 팀 허용 목록 파일(`allowed-dev-databases.json`)이나 `config.json`을 새 호스트가 든 파일로 바꾸면, 그 한 번의 `doctor` 출력에서는 새 호스트가 이름·SID 안에 섞여 있을 때 가려지지 않을 수 있습니다. 다음 실행부터는 새 파일로 가립니다. 플러그인 패널은 worker가 같은 파일을 다시 읽어 가립니다. owner가 이 경우를 받아들이기로 했습니다.

## 안전 원칙

1. **원본 ERP 작업 트리 무오염:** 대상 ERP 저장소의 추적 파일이나 `META-INF/context.xml`을 수정하지 않습니다. 링크 없이 복사해 배포하고, 앱이 쓰는 `upload/`·`doc/`·`ui/js/language/`도 복사본입니다. Gradle은 저장소 안의 ignore된 `build/`·`.gradle/`에 씁니다.
2. **DEV DB 화이트리스트(fail-closed):** 허용 DEV 대상 목록은 코드가 아니라 플러그인 설정, 팀이 나눠 주는 `~/.orca-tomcat-runner/allowed-dev-databases.json`, `config.json` 순서로 관리하며, 미분류·운영 DB는 JVM 기동 전 차단합니다. 운영 DB는 패널에서 두 번 확인한 기동에서만, 플러그인 설정의 운영 접속으로 만든 설정이 운영 항목과 일치할 때 허용합니다. 워크트리에 `context.xml`이 없어도 다른 checkout의 것을 쓰지 않습니다. *(참고: DB 가드는 외부 HTTP/메일/리포트 연동까지 차단하지 않습니다.)*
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
- **패널 버튼:** 기동(디버그 포함)·재시작·동기화·중지는 패널에서 고른 작업트리를 대상으로 합니다. 운영 DB 접속을 설정했으면 **운영 DB로 기동**(운영 인스턴스에는 **운영 DB로 재시작**)이 함께 나오고, 가린 대상을 보여 준 뒤 한 번 더 확인해야 실행합니다. JVM이 없는데 운영 표시가 남은 기록에는 **운영 기록 정리**가 나옵니다([운영 DB 조회 모드](#운영-db-조회-모드)).
- **인스턴스 정리:** 작업트리가 지워지고 중지된 인스턴스에는 "정리 대상" 배지·용량과 **정리** 버튼이, 패널 위쪽에는 정리 대상 개수와 합계 용량이 나옵니다. 정리는 패널 안에서 두 단계로 더 확인해야 실행합니다([삭제된 작업트리 인스턴스 정리](#삭제된-작업트리-인스턴스-정리)).
- **운영 DB 표시:** 운영으로 뜬 인스턴스의 JVM이 살아 있거나(실패·확인 불가 상태 포함) 뜨는 중이면 카드와 인스턴스 목록에 빨간 "운영 DB" 배지와 바로 중지하라는 안내가, 상태바에는 실행 중일 때 `포트 · 운영 DB`가 나옵니다. JVM이 없는 기록에는 보이지 않습니다.
- **명령 팔레트:** `Tomcat: Start / Start (JDWP Debug) / Stop / Restart in current worktree`는 지금 활성인 워크트리를, `Tomcat: Refresh status`는 전체 상태를 다룹니다.
- **상태바:** 누르면 패널을 열기만 합니다.
- **기동 전 DB 상태 배지:** 고른 작업트리에 `doctor --json`을 돌려 `DEV 준비됨`·`운영 DB 차단 예정`·`context.xml 없음`·`DB 설정 확인 필요`·`CLI 버전 확인 필요`·`사전 진단 불가` 중 하나를 보여 줍니다. `context.xml`·`sfw_conf.xml`·`config.json`·`allowed-dev-databases.json`의 수정 시각과 크기, 경로 설정이 그대로면 이전 결과를 다시 씁니다. 배지는 미리보기일 뿐이고, 실제 차단은 `start`할 때 CLI가 다시 판정합니다.
- **실행 환경 (읽기 전용):** 같은 `doctor` 결과로 경로 4개의 값·출처(플러그인 설정 / config.json / 자동 탐지 / 없음)와 개발 DB 허용 목록의 출처·건수·가린 요약을, 플러그인 설정에서 직접 읽은 운영 DB 접속의 건수만 보여 줍니다(값은 보이지 않습니다). 경로가 없거나 틀리면 "플러그인 설정에서 지정" 안내를, 쓰지 않는 아래쪽 개발 DB 목록이 있으면 그쪽을 지우라는 안내를, 목록 형식이 틀리면 몇 번째 줄인지를 띄웁니다. 패널에서는 아무 값도 고칠 수 없습니다.

### 동작 원칙

- 상태는 `state.json`과 PID·loopback 응답으로 판단하고, 폴링할 때 CLI를 띄우지 않습니다. 패널이 보이면 `pollIntervalSeconds`(기본 10초, 5~120초)마다, 보이지 않으면 그 3배(최소 30초)마다 읽고, `state.json`이 바뀌면 바로 다시 읽습니다.
- CLI는 변경 명령(`start`·`restart`·`sync`·`stop`·`remove`)과 DB 배지용 `doctor`에만 `node.exe` + `orca-tomcat-runner.mjs`로 실행합니다. `doctor`는 패널에서 작업트리를 고르거나 새로고침할 때, 그리고 패널이 보이는 동안 선택이 바뀌거나 패널을 열 때 돌고(운영 지문 재게시가 성공했을 때도 패널이 보이면 바로, 닫혀 있으면 다음에 열 때 돕니다), 10초 안에 끝나지 않으면 그 자식만 끝냅니다. 상태 폴링과 팔레트 새로고침에서는 돌리지 않습니다.
- `start`·`restart`는 파이프 없이 분리해 띄우므로 worker가 다시 떠도 이어집니다. 플러그인이 꺼져도 CLI와 JVM을 끝내지 않습니다. 단, worker가 `KILL_ON_JOB_CLOSE` Job Object에 묶여 있으면 위 "Windows Job Object와 `--foreground`"의 조건대로 OS가 함께 끝낼 수 있습니다.
- 실제 Orca에서 `erp-gg` 작업트리를 플러그인으로 기동하면 정상 동작하고, Tomcat을 켠 채 패널을 닫았다 다시 열어도 Tomcat이 계속 살아 있는 것을 확인했습니다(2026-12-04). Orca를 재시작하거나 플러그인을 다시 불러온 경우의 생존은 아직 확인하지 않았습니다.
- 워크트리를 지워도 인스턴스는 자동으로 지우지 않고 "워크트리 없음"으로 표시합니다. 중지된 것은 "정리 대상"으로 표시하고, 사람이 패널에서 확인한 정리 요청 한 번에만 `remove`를 부릅니다. 정리 확인 토큰은 worker가 발급해 `runner.removeArmed` 이벤트로 1단계를 누른 패널에만 보내고 그 패널의 요청에만 쓰며, 60초가 지나거나 한 번 쓰면 사라집니다.
- 기동은 로컬 `erp-gg` 작업트리에서만 됩니다. 원격·WSL·확인되지 않는 작업공간에서는 실행하지 않습니다.
- 명령은 실행 직전에 대상을 다시 대조합니다. 누른 뒤 선택이나 활성 워크트리가 바뀌었으면 실행하지 않고 다시 누르라고 알립니다.
- Orca의 `workspace.list`는 경로가 1,024자를 넘는 행을 빼고 `truncated`로 답합니다. 이때는 활성 대상을 추측하지 않으며, 이미 실행 중인 인스턴스는 목록에서 조회와 중지만 지원합니다.
- 상태 홈은 worker가 하나로 정해 조회와 CLI 실행에 함께 씁니다. Orca는 부모 셸의 임의 환경 변수를 worker에 넘기지 않으므로, 터미널에서 `OTR_HOME`을 바꿔 쓰더라도 Orca 데스크톱에서는 기본 `~/.orca-tomcat-runner`를 씁니다.
- CLI는 설정의 `cliPath`, 비어 있으면 이 저장소의 `bin/`에서 찾습니다. Node는 설정의 `nodePath`를 쓰고, 비어 있으면 `PATH`, `C:\Program Files\nodejs` 순서로 찾습니다.
- 경로 설정 4개(`tomcatHome`·`jdk8Home`·`gradleJdkHome`·`websquareHome`)는 모든 CLI 호출에 `OTR_*` 자식 환경 변수로 넘깁니다. 빈 값도 넘겨 Orca 환경에 남은 같은 이름의 변수가 CLI에 닿지 않게 합니다. 값은 플러그인이 거르지 않고 CLI가 검증합니다. 경로 설정을 바꾸면 `doctor`를 다시 돌립니다.
- 개발 DB 허용 목록 설정은 모든 CLI 호출에 `OTR_DEV_DATABASES`로 넘기고, 바꾸면 `doctor`를 다시 돌립니다. 운영 DB 접속은 패널에서 확인한 운영 `start`·`restart`에만 `OTR_PROD_DATABASES`로 넘기고, 그 밖의 호출에는 빈 값을 넘겨 Orca 환경에 남은 같은 이름의 변수가 CLI에 닿지 않게 합니다. 대신 모든 DB 정책 명령에 운영 지문 `OTR_PROD_FINGERPRINTS`를 넘기고 지문 파일도 맞추며, 운영 접속을 바꾸면 `doctor`를 다시 돌립니다. 확인 토큰은 worker가 발급해 `runner.prodArmed` 이벤트로 열린 패널에만 보내며, 60초가 지나거나 한 번 쓰면 사라집니다.
- DB 정책을 쓰는 명령(`doctor`·`start`·`restart`·`sync`)에는 호환 표시 `--db-lists`를 붙입니다. 새 CLI는 받기만 하고, 설정 DB 목록과 운영 지문을 읽지 못하는 이전 CLI는 이 인자를 몰라 아무것도 하지 않고 `INVALID_ARGUMENT`로 끝납니다. 그러면 배지가 `CLI 버전 확인 필요`가 되고 기동 버튼을 막으며, 설정의 CLI 경로(`cliPath`)를 최신 CLI로 바꾸라고 안내합니다. `stop`·`remove`에는 붙이지 않아 이전 CLI로도 그 CLI가 띄운 인스턴스는 중지할 수 있습니다. `remove`를 모르는 이전 CLI는 정리를 `INVALID_ARGUMENT`로 거절하고, 패널은 CLI 경로를 바꾸라고 안내합니다. 새 CLI가 쓴 `state.json`(`dbMode` 포함)은 이전 CLI가 읽지 못하므로, 새 CLI로 띄운 인스턴스는 새 CLI로 중지하세요.

### 파일 구성

- `orca-plugin.json` — 매니페스트. 권한은 `workspace:read`·`settings:own`·`storage:own`만 씁니다.
- `src/worker.ts` — 연결만 합니다. `monitor.ts`(상태 조회·폴링), `actions.ts`(명령과 오래된 요청 차단), `db-preview.ts`(기동 전 DB 배지), `environment-view.ts`(실행 환경 칸의 글), `db-lines.ts`(운영 DB 접속 읽기, 가린 요약, 지문 파일), `workspace-tracker.ts`(로컬 ERP 작업트리 찾기), `state-reader.ts`, `status-bar.ts`, `open-panel.ts`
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

E2E는 실제 Tomcat을 띄우고 DEV DB 설정을 씁니다. 깨끗한 임시 워크트리에서만 실행하세요. `config.json`·`allowed-dev-databases.json`만 복사한 임시 `OTR_HOME`을 쓰므로 실제 인스턴스는 건드리지 않습니다.

## 지원 범위

- **ERP:** 지금은 `erp-gg`만 기동합니다. `erp-ggfac`·`erp-dcode`는 알아보지만 `UNSUPPORTED_YET`으로 거부하고, 그 밖의 폴더는 `UNSUPPORTED_WORKSPACE`입니다. 작업트리는 `settings.gradle`의 `rootProject.name`과 `src/main/webapp/WEB-INF/web.xml`·`gradle/wrapper/gradle-wrapper.jar`로 판정합니다.
- **운영체제:** Windows 로컬 디스크의 작업트리만 다룹니다. 원격·WSL 작업공간은 플러그인에서 실행하지 않습니다.
- **DB:** 허용 목록은 Oracle SID 형식 접속만 지원합니다.
