# CLI 레퍼런스, Orca 플러그인 및 지원 범위

[← README로 돌아가기](../README.md) · [← 초기 설정 및 공유](getting-started.md) · [← 보안 및 운영 DB 모드](security-and-prod-mode.md)

CLI 7개 명령의 전체 옵션, `start`/`sync` 배포·스테이징 정책, 삭제된 작업트리 인스턴스 정리, Windows Job Object 동작, Orca 4탭 패널 상세, `erp-dcode`·QA 봇 지원 범위, 저장소 구성과 검증 명령을 정리합니다.

---

## 아키텍처와 작업트리 격리

- **여러 ERP 프로젝트:** `erp-gg` · `erp-ggfac` · `erp-dcode` 세 프로젝트의 작업트리를 기동합니다. 경로·운영 접속·운영 비밀번호는 프로젝트마다 따로 둡니다(JNDI 이름은 같아도 운영 DB가 다르기 때문입니다). `erp-dcode`(S-Framework 1.0)는 인스턴스 복사본의 `web.xml`·`sfw_conf.xml` 경로만 치환해 원본 작업트리를 건드리지 않고 띄웁니다.
- **작업트리별 격리 Tomcat:** 작업트리마다 `CATALINA_BASE`를 따로 만들고, Gradle 증분 빌드 결과와 webapp을 그 안에 복사해 Tomcat 7을 띄웁니다. 여러 작업트리를 동시에 띄워도 포트·로그·세션·WebSquare 홈이 섞이지 않으며, 기본 HTTP 포트 대역(`18080~18179`)도 프로젝트별로 분리해(`erp-gg` `18080~18109` · `erp-ggfac` `18110~18139` · `erp-dcode` `18140~18169`) 같은 컨텍스트 경로(`/hypertexERP/`)를 쓰는 세 프로젝트를 번갈아 띄울 때 브라우저 캐시(`login.css`·`websquare.html` 등)와 `sessionStorage`가 충돌하지 않도록 격리합니다.
- **원본 작업트리 무오염:** 원본 ERP 저장소의 추적 파일과 `META-INF/context.xml`은 건드리지 않습니다. Tomcat은 복사본만 봅니다.
- **두 가지 쓰는 법:** 독립 CLI 런처 `orca-tomcat-runner`(1안, Node.js 24, 외부 런타임 의존성 0)와 Orca 로컬 dev 플러그인 `tomcat-runner`(3안)입니다. 플러그인은 CLI를 호출하는 얇은 UI입니다.

![원본 작업트리, DB 가드, 인스턴스 폴더, Tomcat JVM의 관계](images/instance-layout.svg)

Tomcat 설치본(`CATALINA_HOME`)은 모든 인스턴스가 함께 쓰고, `CATALINA_BASE`는 `~/.orca-tomcat-runner/instances/<워크트리 해시 12자>/`에 작업트리마다 하나씩 둡니다. DB 접속 설정은 DB 가드를 통과한 것만 인스턴스에 들어갑니다.

---

## CLI 명령과 옵션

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
| `doctor` | 작업트리 종류, 경로 4개(값·출처·통과), HTTP 포트 대역(기본/사용자 지정 검증), 운영 지문(건수), `context.xml`, DB 가드(`erp-dcode`는 경로 치환 대상 메모리 사전 점검 포함)를 점검합니다. 운영 지문이 없어도 막지 않고 알립니다. Tomcat은 띄우지 않습니다. |
| `start` | 빌드하고 인스턴스 폴더에 복사한 뒤 Tomcat을 띄우고 준비될 때까지 기다립니다. |
| `stop` | 소유권을 확인한 뒤 Tomcat을 정상 종료합니다. `--id`로 워크트리가 지워진 인스턴스도 끌 수 있습니다. |
| `restart` | 끄고 다시 `start`합니다. |
| `status` | 현재 작업트리, 또는 `--all`로 모든 인스턴스의 상태를 보여 줍니다. |
| `sync` | 인스턴스 폴더에 화면·JSP·쿼리 같은 webapp 파일만 다시 맞춥니다. JVM은 그대로 둡니다. |
| `remove` | 작업트리가 지워지고 Tomcat이 중지된 인스턴스의 폴더 하나를 지웁니다([삭제된 작업트리 인스턴스 정리](#삭제된-작업트리-인스턴스-정리)). |

- `--workspace`를 생략하면 현재 폴더를 씁니다.
- `start`는 빌드 300초와 준비 확인 120초(`--timeout`으로 변경)를 따로 잽니다. `--no-build`면 빌드를 건너뜁니다.
- `--port`를 주지 않으면 해당 프로젝트의 최종 HTTP 대역에서 빈 포트를 자동으로 고릅니다. 기본 대역은 `erp-gg` `18080~18109` · `erp-ggfac` `18110~18139` · `erp-dcode` `18140~18169`이며, 설정 탭의 **HTTP 포트 대역 (고급)**(`<프로젝트>.httpPortRange`)이나 `OTR_HTTP_PORT_RANGE`로 범위(`8082-8090`) 또는 단일 포트(`8082`)를 직접 지정할 수 있습니다.
  - 입력 규칙(패널·worker·CLI 단일 규칙): 빈 문자열은 기본 대역, `1024 <= 시작 <= 끝 <= 65535` 정수만 허용(선행 0·음수·소수·문자 섞임 거부), 내부 예약 대역(`shutdown 18500~18599` · `JDWP 15005~15104`)과 겹치면 저장 및 CLI(`CONFIG_INVALID`)에서 차단합니다.
  - 다른 프로젝트의 유효 HTTP 대역과 겹칠 때는 `설정` 탭과 `실행` 탭(사전 진단)에 경고를 표시하되 저장과 기동은 허용합니다(두 프로젝트 대역을 차례로 옮길 수 있게 하기 위함).
  - 직전에 쓰던 포트가 최종 적용된 대역 안에 있고 비어 있으면 다시 쓰며, 구버전 `state.json`이나 대역 변경으로 직전 포트가 대역 밖이면 `start`·`restart` 시 새 대역의 첫 빈 포트로 자동 이관합니다. 명시적으로 `--port <n>`을 주면 대역 밖 포트도 비어 있을 때 그대로 허용합니다. `--debug`는 JDWP를 켜고, 포트를 생략하면 자동으로 고릅니다.
- `--context-xml`로 작업트리 밖의 `context.xml`을 명시할 수 있습니다. 명시하지 않으면 작업트리의 `src/main/webapp/META-INF/context.xml`만 씁니다.
- `--json`은 stdout에 문서 하나만 내고 진행 문구는 stderr로 보냅니다. 종료 코드는 성공 0, 실패 1, 인자 오류 2입니다.
- `--db-lists`(이전 플러그인은 `--split-settings`)는 Orca 플러그인이 `doctor`·`start`·`restart`·`sync`에 붙이는 호환 표시입니다. 동작은 바뀌지 않으므로 터미널에서는 쓸 필요가 없습니다.
- `--instance`는 플러그인이 `restart`(확인한 인스턴스 UUID), 운영 `start`(확인 때 본 기록의 UUID, 없었으면 `none`), `remove`(정리를 확인한 인스턴스 UUID)에 붙여, 잠금 안의 기록이 그대로일 때만 실행하게 합니다. 바뀌었거나 재시작할 인스턴스가 그사이 이미 중지됐으면 끄거나 띄우거나 지우기 전에 `INSTANCE_CHANGED`로 멈춥니다.
- `--allow-prod`는 패널에서 운영 기동을 확인했을 때 플러그인이 붙입니다. 운영 접속은 플러그인만 넘기므로 터미널에서 이 인자만 주면 `CONFIG_MISSING`으로 멈춥니다([운영 DB 조회 모드](security-and-prod-mode.md#운영-db-조회-모드)).
- 플러그인은 패널에서 누른 `start`·`restart`·`sync`마다 일회용 패널 표(`OTR_PANEL_LAUNCH`)를 붙여, 운영 지문이 비어 있을 때 패널 실행과 CLI 직접 실행을 구분합니다(팔레트 명령에는 붙이지 않음, [DB 가드](security-and-prod-mode.md#db-가드)).

### `start`가 하는 일

![start 명령의 단계: DB 가드, 포트 할당, Gradle 빌드, 배포 복사, Tomcat 설정 작성, JVM 기동, 준비 확인](images/start-flow.svg)

각 단계의 `phase`는 `state.json`에 그대로 기록되므로 `status`와 플러그인이 진행 상황을 읽을 수 있습니다. DB 가드는 인스턴스 잠금을 잡기 전에 돌기 때문에, 막히면 포트도 잡지 않고 끝납니다.

---

## 동기화와 다시 시작 (`sync` / `start` 스테이징 정책)

어느 쪽을 쓸지는 무엇을 바꿨는지로 정합니다.

| 바꾼 것 | 쓸 명령 | 이유 |
|---|---|---|
| 화면·JSP·쿼리 등 `src/main/webapp` 파일 | `sync` | 실행 중인 JVM을 그대로 두고 파일만 맞춥니다. |
| Java 클래스, jar | `restart` | JVM이 잡고 있는 클래스와 jar는 `sync`가 바꾸지 않습니다. |

- `sync`는 한 번이라도 `start`한 작업트리에서만 됩니다. `src/main/webapp`을 맞추고, `WEB-INF/config/sfw_conf.xml`은 DB 가드로 다시 검사한 뒤 검사본을 배포합니다. `erp-dcode`는 `start`·`sync` 모두 경로를 치환한 `WEB-INF/web.xml`과 `WEB-INF/config/sfw_conf.xml`을 인스턴스 복사본에만 배포하며, 원본의 고정 경로가 치환본을 덮어쓰지 않도록 webapp 동기화(`syncWebapp`)에서 `WEB-INF/web.xml`도 건너뜁니다.
- `restart`는 직전 디버그·`--context-xml` 설정을 그대로 쓰고, HTTP 포트는 최종 적용된 프로젝트 HTTP 대역(기본 대역 또는 설정 탭 **HTTP 포트 대역 (고급)**·`OTR_HTTP_PORT_RANGE`로 지정한 대역) 안에서 비어 있으면 직전 포트를 유지하며, 사용 중이거나 구버전 `state.json`·대역 변경 등으로 대역 밖이면 적용된 대역의 첫 빈 포트를 고릅니다. 새 설정이 DB 가드에 막히면 실행 중인 서버를 끄기 전에 멈춥니다. `--no-build`를 주지 않으면 빌드도 다시 합니다.

`sync`(그리고 `start`의 webapp 복사)는 경로마다 정책을 다르게 적용합니다(`src/staging.ts`). 경로는 `src/main/webapp` 기준이며 대소문자를 가리지 않습니다.

| 경로 | 정책 | 동작 |
|---|---|---|
| 아래에 없는 모든 파일 (`doc/template/` 포함) | source | 원본과 같게 맞추고, 원본에 없는 파일은 지웁니다. 수정 시각과 크기로 비교합니다. |
| `upload/`, `doc/`, `ui/js/language/`, `WEB-INF/xfw/`, `WEB-INF/log/` | seed | 앱이 실행 중에 쓰는 곳입니다. 원본이 더 새로울 때만 덮어쓰고, 지우지 않습니다. |
| `WEB-INF/classes/`, `WEB-INF/lib/`, `WEB-INF/config/sfw_conf.xml` (`erp-dcode`는 `WEB-INF/web.xml` 포함) | ignore | webapp 동기화가 다루지 않습니다. classes와 jar는 `start`·`restart`가, `sfw_conf.xml`(과 `erp-dcode`의 `web.xml`)은 검사·치환본으로 따로 배포합니다. |
| `META-INF/context.xml` | 배포 안 함 | 복사하지 않습니다. DB 접속은 검사를 통과한 `Resource`만 인스턴스의 Context 설정에 넣습니다. |
| 심볼릭 링크·정션 | 거부 | 복사본에 쓸 때 원본이 바뀌지 않도록, 원본 안에서 링크를 만나면 `STAGING_FAILED`로 멈춥니다. |

`start`는 여기에 더해 `WEB-INF/classes`를 빌드 결과로 통째 교체하고 `work/`(JSP 캐시)를 비우며, jar는 `WEB-INF/lib`와 `libs/`에서 모읍니다(`servlet-api-2.4.jar` 제외).

---

## 삭제된 작업트리 인스턴스 정리

작업트리를 지워도 인스턴스 폴더(`~/.orca-tomcat-runner/instances/<id>/`, 보통 200~270MB)는 남습니다. 자동으로는 지우지 않고, 패널의 **정리** 버튼이나 `remove` 명령으로 하나씩 지웁니다.

- **정리 대상:** 작업트리 폴더가 없고(패널의 "작업트리 없음") Tomcat이 중지된 인스턴스만입니다. 패널은 상태가 `stopped`·`stale`·`failed`이고 기록된 JVM이 살아 있지 않으며 작업 중이 아닌 기록을 정리 대상으로 봅니다. 실행 중·기동 중·확인 불가(`unknown`)이거나 작업트리가 남아 있는 인스턴스는 대상이 아닙니다.
- **표시:** 정리 대상 행에 `정리 대상 · 용량` 배지가, 인스턴스 탭 제목 아래에 정리 대상 개수와 합계 용량이 나옵니다. 용량은 worker가 정리 대상 폴더만 링크(정션 포함)를 따라가지 않고 계산해 기록(UUID·갱신 시각)이 바뀔 때까지 재사용합니다. 계산 중에는 "용량 확인 중", 폴더가 링크이거나 내부 항목을 읽지 못하면 "용량 확인 불가"로 보이며(합계 제외), CLI `status`에는 용량을 싣지 않습니다.
- **버튼 동작:** 행의 **정리**를 누르면 worker가 대상 여부를 다시 확인해 확인 토큰을 누른 패널에만 보냅니다(`runner.removeArmed`). 패널 안 확인 상자에서 **폴더 지우기**를 누른 뒤 3초 안에 **정말 지우기**를 한 번 더 눌러야 실행합니다(브라우저 확인 창 미사용). 토큰은 해당 패널에서 60초 안에 한 번만 쓸 수 있고, 토큰이 없거나 다른 패널에서 `runner.remove`를 부르면 CLI를 띄우지 않습니다.
- **지우는 것:** 해당 인스턴스 폴더 하나(`app/`, `conf/`, `logs/`·`log/`, `state.json` 등)만 지웁니다. 작업트리, 다른 인스턴스, `OTR_HOME`의 설정·지문 파일(`config.json`·`prod-fingerprints.json` 등)은 건드리지 않습니다. 되돌릴 수 없으므로 필요한 로그는 먼저 옮기세요.
- **CLI가 잠금 안에서 다시 보는 것:** `remove`는 인스턴스 잠금을 잡은 뒤(다른 명령이 쥐고 있으면 최대 10초 대기, 폴더는 새로 만들지 않아 이미 지워졌으면 `INSTANCE_NOT_FOUND`) 아래를 재검증하고 하나라도 어긋나면 지우지 않습니다.
  - `--instance`와 기록의 UUID 일치(`INSTANCE_CHANGED`).
  - 기록된 작업트리 경로 부재(`WORKSPACE_PRESENT`, 상대 경로·권한 오류로 확인 불가면 남아 있는 것으로 간주).
  - 이 인스턴스의 JVM 부재(`ALREADY_RUNNING`, 프로세스 조회·소유권 확인 불가나 명령행을 읽을 수 없는 `java.exe`가 있으면 `OWNERSHIP_UNKNOWN`). 기록 상태·PID와 무관하게 `-Dotr.instance`를 단 `java.exe`가 있으면(PID 기록 전 기동 포함) 지우지 않습니다.
  - 대상이 `OTR_HOME/instances/` 바로 아래의 정상 폴더인지(`UNSAFE_PATH`, `OTR_HOME`·`instances`·인스턴스 폴더가 링크/정션이거나 실제 경로·`state.json`의 `instanceDir`과 다르면 잠금 생성 전에도 거부).
- **지우는 방법:** 먼저 같은 `instances/` 안의 숨은 이름(`.removing-<id>-<uuid>`)으로 이동합니다. 파일 잠금으로 이동하지 못하면 하나도 지우지 않고 `REMOVE_FAILED`로 끝납니다. 재시도마다 작업트리·경로 조건을 다시 보며, 이동 직후 작업트리가 다시 생겼으면 원위치로 되돌리고 취소합니다(`WORKSPACE_PRESENT`). 이동 뒤에는 내부 링크(정션 포함)를 따라가지 않고 링크 자체만 지우며 읽기 전용 파일도 정리합니다. 중간 실패 시 `REMOVE_FAILED`와 함께 남은 숨은 폴더 경로를 알리며, 패널과 `status`는 숨은 폴더를 인스턴스로 보지 않습니다.
- **운영 DB 모드 인스턴스:** 운영으로 떴던 기록(`dbMode: "prod"`)도 조건이 맞으면 정리 대상입니다. 확인 상자에 운영 기록이라는 안내가 나오고, 폴더 안에 남은 운영 접속 설정(`conf/Catalina/localhost/hypertexERP.xml`)과 운영으로 뜬 동안의 로그도 함께 지워집니다.
- **주의:** 작업트리가 빠진 외장·네트워크 드라이브에 있으면 그 드라이브가 연결되지 않은 동안 "없음"으로 보여 정리 대상이 될 수 있습니다. 지워지는 것은 인스턴스 사본뿐이고 다음 `start`가 다시 만들지만, 드라이브를 연결한 뒤 정리하세요.

```text
node <이 저장소>/bin/orca-tomcat-runner.mjs remove --id <hash> [--instance <uuid>]
```

---

## Windows Job Object와 `--foreground`

`start`는 기본으로 JVM을 detached로 띄우므로 CLI가 끝나도 Tomcat이 남습니다. 그러나 CLI를 실행한 셸이 `KILL_ON_JOB_CLOSE` Job Object에 묶여 있으면 **그 셸이 끝날 때 detached JVM도 OS가 함께 종료합니다.** 에이전트의 비대화형 셸 도구에서 실제로 확인한 동작입니다.

- 서버를 오래 쓰려면 Orca 터미널이나 일반 PowerShell처럼 계속 살아 있는 곳에서 `start`하세요.
- 에이전트 도구에서는 기동·확인·중지를 한 프로세스 안에서 이어서 실행하거나, 백그라운드 명령으로 `start --foreground`를 쓰세요.
- `--foreground`는 JVM이 끝날 때까지 CLI가 기다립니다. Ctrl+C(SIGINT)·SIGTERM을 받으면 준비 중에는 기동을 중단하고(`INTERRUPTED`) 띄운 JVM을 정리하며, 준비된 뒤에는 같은 소유권 확인을 거쳐 정상 종료합니다. 다른 터미널의 `stop`도 그대로 동작합니다.
- Windows에서 다른 프로세스가 kill로 보낸 SIGINT·SIGTERM은 핸들러를 거치지 않고 CLI를 바로 끝냅니다. 밖에서 멈출 때는 `stop`을 쓰세요.
- 함께 종료된 인스턴스는 다음 `status`에서 `stale`로 보이며 그대로 다시 `start`할 수 있습니다.

---

## Orca 플러그인 (`plugin/`)

Orca 상태바와 오른쪽 사이드바 패널에서 로컬 `erp-gg` · `erp-ggfac` · `erp-dcode` 세 프로젝트 작업트리의 Tomcat을 다룹니다. 빌드 단계와 npm 의존성이 없고 `plugin/` 밖 파일을 import하지 않습니다.

![패널·상태바, worker 모듈, CLI, 인스턴스 상태의 관계](images/plugin-architecture.svg)

### 화면과 명령

패널은 탭 넷(**실행**·**인스턴스**·**설정**·**공유**)으로 나뉩니다. 마지막으로 본 탭은 다음에 패널을 열 때도 남습니다.

| 탭 | 보이는 것(위→아래) |
|---|---|
| **실행** | 작업트리 선택기와 새로고침(한 줄) → 고른 작업트리 카드(제목은 작업트리, 설명은 `프로젝트 · 브랜치`) → 상태 배지·URL → **기동을 막는 문제와 명령 결과 안내**(버튼보다 위) → 일반 버튼(기동·디버그 기동 또는 동기화·재시작·중지·브라우저 열기) → 구분선 아래 운영 버튼(운영 DB로 기동·재시작, 운영 기록 정리)과 그 프로젝트 운영 접속 요약(`erp-ggfac 운영 접속 1/2`) → 운영 기동 두 단계 확인(운영으로 바꿀 Resource와 개발 DB 그대로 둘 Resource) → **자세히**(포트·PID·DB·로그, 기본 접힘). |
| **인스턴스** | 제목(`인스턴스 N · 실행 중 M`)과 새로고침 → 정리 대상 합계 → 이 탭에서 누른 명령의 결과 → 프로젝트별 묶음(state.json의 실제 `erpType` 기준, 묶음 머리에 실행 중 수). 행 배지는 상태와 보조 표시 하나(운영 DB, `정리 대상 · 용량`, 작업트리 없음, 조회 실패 중 하나)만 둡니다. 다른 탭의 안내는 되풀이하지 않습니다. |
| **설정** | 프로젝트 고르기(상태 요약 `erp-gg · 운영 접속 2건 · 비밀번호 2/2`, 경로 문제가 있으면 `· 경로 문제 1곳`, 포트 대역 오류 시 `· 포트 대역 오류`, 고친 칸 수) → 예전 설정 이전 문제(있을 때만) → 운영 목록이 비었다는 경고(있을 때만) → **운영 DB 접속**(접속 줄과 이름별 비밀번호 칸, 문제가 없으면 접힘 — 접힌 헤더에 건수·비밀번호 저장 수·보관함 상태·오류 여부·편집 건수 요약, 새 형식 오류·비밀번호 누락·검증 실패·외부 변경 시 자동 펼침) → **실행 경로 (고급)**(쓰는 경로 4개의 값·출처와 입력 칸, 문제가 없으면 접힘) → **HTTP 포트 대역 (고급)**(현재 적용 대역 요약 예: `기본 18080~18109` / `사용자 지정 8082~8090`, 타 프로젝트 겹침 경고, 입력 칸, 문제가 없으면 접힘, 형식 오류·검증 실패 시 자동 펼침) → 고친 칸 수와 되돌리기·저장. 상시 안내 문단과 비차단 경고는 아래 **경고·안내 닫기와 자동 숨김** 규칙을 따르고, 저장·설정을 막는 오류는 그대로 남습니다. |
| **공유** | 제목(설정 내보내기·가져오기) → 내보낼 프로젝트 선택·내보내기·내용 보기(복사용 칸) → 접힌 **가져오기**(붙여넣기 칸·미리보기·확인하고 저장) → 결과·오류 안내. 상시 안내 문단은 아래 **경고·안내 닫기와 자동 숨김** 규칙을 따릅니다. |

- **작업트리 선택기:** Orca에 열린 로컬 ERP 작업트리를 프로젝트 이름 머리(고를 수 없는 옵션) 아래에 들여 씁니다. ERP가 아닌 작업공간(봇 채팅 등)에 있어도 고를 수 있고, 고른 작업트리는 `storage:own`에 기억합니다. ERP 작업트리 탭으로 옮기면 선택도 따라갑니다.
- **패널 버튼:** 기동(디버그 포함)·재시작·동기화·중지는 패널에서 고른 작업트리를 대상으로 합니다. 그 프로젝트의 운영 DB 접속을 설정했으면 구분선 아래에 **운영 DB로 기동**(운영 인스턴스에는 **운영 DB로 재시작**)이 나오고, 가린 대상을 보여 준 뒤 한 번 더 확인해야 실행합니다. JVM이 없는데 운영 표시가 남은 기록에는 **운영 기록 정리**가 나옵니다([운영 DB 조회 모드](security-and-prod-mode.md#운영-db-조회-모드)).
- **인스턴스 정리:** 작업트리가 지워지고 중지된 인스턴스에는 `정리 대상 · 용량` 배지와 **정리** 버튼이, 인스턴스 탭 제목 아래에는 정리 대상 개수와 합계 용량이 나옵니다. 정리는 패널 안에서 두 단계로 더 확인해야 실행합니다([삭제된 작업트리 인스턴스 정리](#삭제된-작업트리-인스턴스-정리)).
- **운영 DB 표시:** 운영으로 뜬 인스턴스의 JVM이 살아 있거나(실패·확인 불가 상태 포함) 뜨는 중이면 카드와 인스턴스 목록에 빨간 "운영 DB" 배지와, 카드에는 어느 Resource가 운영이고 개발인지(`운영 DB(확인 필요): HYPERTEXERP · 개발 DB 그대로: FACTORY`)와 바로 중지하라는 안내가, 상태바에는 실행 중일 때 `포트 · 운영 DB`가 나옵니다. JVM이 없는 기록에는 보이지 않습니다.
- **명령 팔레트:** `Tomcat: Start / Start (JDWP Debug) / Stop / Restart in current worktree`는 지금 활성인 워크트리를, `Tomcat: Refresh status`는 전체 상태를 다룹니다.
- **상태바:** 누르면 패널을 열기만 합니다.
- **명령 결과 안내:** 실행 탭 명령 결과는 카드에, 인스턴스 탭의 중지·정리 결과는 인스턴스 탭에 표시합니다.
  - 기동·재시작 실패가 상태 파일에 남았으면 안내는 실패만 알리고 자세한 내용은 카드의 마지막 오류에 보입니다. 상태 파일 기록 **전에** 실패하면(DB 가드 차단 등) worker가 해당 작업트리에 `doctor`를 바로 재실행해 카드 위쪽에 원인을 보이고, 중지·동기화·정리 실패에는 CLI 이유를 그대로 보입니다.
  - 성공 안내는 10초 뒤 자동으로 사라지고, 실패·즉시 거절 안내는 닫기(×)·새로고침(**다시 점검** 포함)·패널 재열기로 지웁니다(상태 파일의 마지막 오류는 카드에 유지).
  - 설정 탭 저장 결과와 공유 탭 내보내기·가져오기 결과도 같습니다. 성공·취소 안내는 닫기(×)가 있고 10초 뒤 사라지며, 숨김을 기억하지 않아 같은 일을 다시 하면 같은 글이 다시 보입니다. 공유 탭 실패 안내는 자동으로 사라지지 않고 닫기(×)로 지우며, 다음 내보내기·가져오기 결과가 대신하거나 패널을 다시 열면 없어집니다. 설정 탭의 "저장하지 못했습니다"는 다시 저장하거나 되돌릴 때까지 남습니다. 응답이 오기 전에 패널을 닫으면, 그 패널이 보낸 요청의 늦은 응답(성공·실패 모두)은 다시 연 패널의 화면을 바꾸지 않습니다. 저장·가져오기·내보내기 결과, 저장 뒤 설정 다시 읽기(입력값·읽기 오류), 상태 조회·새로고침 스냅샷(경고와 그 10초), 기동·중지 등 명령과 작업트리 고르기·브라우저 열기·운영 기동과 인스턴스 정리의 첫 단계·안내 닫기의 실패 안내가 모두 그렇습니다. 패널을 닫으면 그 패널이 기다리던 운영 기동·정리 확인도 버려, 늦게 온 확인이 다시 연 패널에 두 단계 확인 상자를 열지 않습니다.
- **기동 전 점검과 오류 안내:** 고른 작업트리에 `doctor --json`을 돌립니다(실제 차단은 `start` 시 CLI가 다시 판정).
  - 정상이면 카드에 `개발 DB`(또는 `DB 확인 중…`) 배지와 `개발 DB(운영 목록에 없음): HYPERTEXERP, FACTORY` 한 줄을 보입니다(판정 불가 접속은 `판정 불가(개발로 봄): sfw_conf.xml의 MSSQL_TEST`처럼 파일·이름을 함께 표시, 가려진 이름은 `(이름 숨김)`).
  - 차단 문제가 있으면 버튼 위에 한국어 제목, `[프로젝트] 파일·JNDI 이름·설정 칸·줄 번호별 원인과 해결법`, `오류 코드`를 띄우고 설정 문제면 **「<프로젝트> 설정 열기」** 버튼을 제공합니다(예: `PROD_DB_BLOCKED`, `URL_UNRECOGNIZED`, `CONFIG_MISSING`, `RENDER_FAILED`의 `erp-dcode` 파일·치환 항목 안내). 운영체제 영문 오류(`EBUSY` 등)는 한국어 설명을 앞에 붙입니다.
  - 기동을 막지 않는 경고(보조 JNDI 누락, 판정 불가 접속, 전체 운영 접속 비어 있음)는 "DB 설정 경고"로 보이고, 닫기(×)로 숨기거나 10초 뒤 자동으로 숨습니다(줄마다 기억해 새 줄만 다시 보임). 이름·파일 부품은 CLI가 가린 구조에서만 조립하며, `context.xml`·`sfw_conf.xml`·`WEB-INF/web.xml`·`config.json`·`allowed-dev-databases.json`의 수정 시각·크기와 프로젝트 설정이 그대로면 이전 결과를 재사용합니다.
- **설정 탭 — 운영 DB 접속 · 실행 경로 (고급) · HTTP 포트 대역 (고급):** 세 구역 모두 문제가 없으면 접혀 있습니다. 운영 DB 접속 구역은 접힌 헤더 요약에 건수·비밀번호 저장 수(보관함 상태·편집 건수 포함)를 보이고, 형식 오류·비밀번호 누락·보관함 불가·저장 검증 실패 등 문제가 있으면 자동으로 펼쳐 이유와 입력 칸을 보여 줍니다. 실행 경로 (고급)은 실행 탭에서 고른 작업트리가 같은 프로젝트일 때 `doctor` 결과로 경로 4개의 값·출처(플러그인 설정 / config.json / 자동 탐지 / 없음)를 표시합니다(문제 있을 때만 자동 펼침). **HTTP 포트 대역 (고급)**은 접힌 헤더에 현재 적용 대역(`기본 18080~18109` 또는 `사용자 지정 8082~8090` 등)과 타 프로젝트 겹침·오류·편집 건수를 요약하며, 잘못된 형식이나 저장 검증 실패 시 자동으로 펼쳐집니다. **다시 점검**으로 `doctor`를 다시 실행합니다.
- **설정 탭 — 편집:** 고른 프로젝트의 경로 4개, HTTP 포트 대역(범위 `8082-8090` 또는 단일 포트 `8082`, 비우면 기본 대역), 운영 DB 접속(`JNDI이름=host:port:SID|계정`), 이름별 비밀번호 칸을 편집합니다.
  - 틀린 칸 아래에는 `[프로젝트] 칸 이름 N번째 줄…` 이유만 보이며(줄 내용 미노출), 오류가 하나라도 있으면 저장하지 않습니다.
  - **저장**은 고친 칸만 보내 worker가 CLI와 같은 형식 검사 후 해당 프로젝트의 설정 칸과 보관함 키만 저장하고 `doctor`를 다시 돌립니다(다른 프로젝트 값과 다른 화면에서 바뀐 다른 칸은 보존, 고치던 칸 자체가 밖에서 바뀌면 충돌 알림). 보관함 저장 뒤 설정 쓰기 실패·충돌 시 보관함을 되돌립니다. **되돌리기**는 고른 프로젝트의 편집 중인 값을 현재 설정으로 되돌립니다.
- **경고·안내 닫기와 자동 숨김:** 상태가 이어지는 동안 계속 그려지는 비차단 경고·팁에는 닫기(×)가 있고, 실제로 화면에 그려진 동안(패널이 보이고, 그 탭이 열려 있고, 접히는 구역이면 펼쳐져 있음) 10초가 지나면 숨습니다.
  - **숨는 것:** 실행 탭의 DB 설정 경고·HTTP 포트 대역 경고·작업공간 목록 오류와 잘림 경고·운영 DB 비밀번호 미등록 안내, 인스턴스 탭의 정리 대상 안내·상태 확인 실패 경고, 설정 탭의 운영 DB 접속 비어 있음 경고·다른 프로젝트 포트 대역 겹침 경고·가져오기 미리보기 안내·비밀번호 미등록 안내, 설정·공유 탭의 설명 문단.
  - **기억:** 닫았거나 자동으로 숨은 내용은 패널이 열쇠(안내 이름, 프로젝트에 딸린 경고면 프로젝트, 글의 해시)만 worker에 보내고(`runner.hideNotices`, 한 번에 50개까지), worker가 요청을 하나씩 처리해 `storage:own`의 `settingsTips`에 열쇠와 숨긴 시각만 합쳐 기록합니다. 그래서 폴링·새로고침·패널 재열기 뒤에도 다시 뜨지 않습니다(worker는 이 모양의 열쇠만 받아 글·호스트·계정은 남기지 않고, 200개를 넘으면 오래 숨긴 것부터 버림). 패널은 기록을 읽기만 하므로 두 패널이 함께 숨겨도 서로의 기록을 덮지 않고, 패널이 열려 있는 동안 그 패널에서 숨긴 것은 기록이 상한에 밀리거나 기록에 실패해도 다시 뜨지 않습니다(실패해도 오류 상자는 띄우지 않음). 작업트리는 열쇠에 넣지 않아 같은 프로젝트의 다른 작업트리에서 같은 글은 다시 뜨지 않습니다. 글이 바뀌거나 새 줄이 더해지면 그것만 다시 보이고 다시 10초를 셉니다. 정리 대상 안내는 개수, 가져오기 미리보기 안내는 가져온 파일 글이 같으면 같은 안내로 봅니다. 예전 판이 남긴 기억(`firstSeen`만 있는 열쇠 포함)은 이미 본 안내로 보고 숨깁니다.
  - 탭 전환·작업트리 전환·구역 접기·패널 숨김으로 화면에서 사라지면 10초를 버리고, 다시 그려지면 새로 셉니다. 10초는 그려진 곳(탭, 실행 탭은 고른 작업트리까지)마다 세므로, 같은 안내가 다른 탭이나 다른 작업트리에 끊김 없이 이어 그려져도 그곳에서 새로 셉니다. 같은 내용의 폴링은 10초를 늦추지 않으며, 패널을 닫으면 타이머를 모두 정리합니다.
  - **남는 것(닫기·자동 숨김 없음):** 기동 전 점검 판정 상자(차단·확인 필요), CLI를 쓸 수 없음, 운영 DB 접속·HTTP 포트 대역 형식 오류, 마지막 오류, 운영 DB로 실행 중, 운영 기동·인스턴스 정리의 두 단계 확인, 설정을 읽지 못함·저장하지 못함, 예전 설정 이전 문제, 암호화 보관함을 쓸 수 없음, 가져오기 미리보기 확인 상자, 칸 오류. 운영 기동을 막는 이유가 보관함 사용 불가·확인 불가·읽기 실패·예전 설정 이전 실패면 그대로 남고, 비밀번호 미등록뿐일 때만 숨습니다(worker가 이유를 `ProdSecretsView.blocked.cause`로 구분). 실패한 명령 결과와 요청 거절 안내는 자동으로 숨지 않고 닫기(×)가 있으며, 위 결과 안내의 초기화 조건(새로고침·패널 재열기, 거절 안내는 다음 요청)으로도 지워집니다.
  - 숨김은 표시만 바꿉니다. 비밀번호 미등록 안내를 숨겨도 운영 기동 버튼의 비활성화·툴팁, 접힌 머리 요약(`비밀번호 1/2`), 구역 자동 펼침은 그대로입니다.
- **Orca 컴포넌트로 대신한 것:** 선택기에 그룹(`optgroup`)이 없어 고를 수 없는 머리 옵션과 넓은 빈칸으로 들여 씁니다. 점선 구분은 `Separator`로, 설정 칸 오류는 `Field`의 `error`로, 구역 접기는 `Collapsible`로 대신합니다. 모달이 없어 확인 단계는 패널 안 안내로 둡니다.

### 동작 원칙

- 상태는 `state.json`과 PID·loopback 응답으로 판단하고, 폴링할 때 CLI를 띄우지 않습니다. 패널이 보이면 `pollIntervalSeconds`(기본 10초, 5~120초)마다, 보이지 않으면 그 3배(최소 30초)마다 읽고, `state.json`이 바뀌면 바로 다시 읽습니다.
- CLI는 변경 명령(`start`·`restart`·`sync`·`stop`·`remove`)과 DB 배지용 `doctor`에만 `node.exe` + `orca-tomcat-runner.mjs`로 실행합니다. `doctor`는 패널에서 작업트리를 고르거나 새로고침할 때, 그리고 패널이 보이는 동안 선택이 바뀌거나 패널을 열 때 돌고(운영 지문 재게시가 성공했을 때도 패널이 보이면 바로, 닫혀 있으면 다음에 열 때 돕니다), 10초 안에 끝나지 않으면 그 자식만 끝냅니다. 상태 폴링과 팔레트 새로고침에서는 돌리지 않습니다.
- `start`·`restart`는 파이프 없이 분리해 띄우므로 worker가 다시 떠도 이어집니다. 플러그인이 꺼져도 CLI와 JVM을 끝내지 않습니다. 단, worker가 `KILL_ON_JOB_CLOSE` Job Object에 묶여 있으면 위 [Windows Job Object와 `--foreground`](#windows-job-object와---foreground)의 조건대로 OS가 함께 끝낼 수 있습니다.
- 실제 Orca에서 `erp-gg` 작업트리를 플러그인으로 기동하면 정상 동작하고, Tomcat을 켠 채 패널을 닫았다 다시 열어도 Tomcat이 계속 살아 있는 것을 확인했습니다(2026-12-04). Orca를 재시작하거나 플러그인을 다시 불러온 경우의 생존은 아직 확인하지 않았습니다.
- 설정 탭 저장(`runner.saveSettings`)과 가져오기 저장(`runner.importSettings`)은 1단계(`runner.armSettings`)에서 worker가 `runner.settingsArmed` 이벤트로 해당 패널에만 보낸 일회용 토큰(60초)이 있어야 실행되므로, `orca plugin dev request` 같은 비패널 호출로는 설정을 바꿀 수 없습니다. 편집 칸은 패널이 플러그인 설정을 직접 읽어 채우므로, 운영 DB 접속·경로 설정 원문이 worker 요청 응답에 실리지 않습니다.
- 워크트리를 지워도 인스턴스는 자동으로 지우지 않고 "작업트리 없음"으로 표시합니다. 중지된 것은 "정리 대상"으로 표시하고, 사람이 패널에서 확인한 정리 요청 한 번에만 `remove`를 부릅니다. 정리 확인 토큰은 worker가 발급해 `runner.removeArmed` 이벤트로 1단계를 누른 패널에만 보내고 그 패널의 요청에만 쓰며, 60초가 지나거나 한 번 쓰면 사라집니다.
- 기동은 로컬 `erp-gg` · `erp-ggfac` · `erp-dcode` 작업트리에서만 됩니다. 원격·WSL·확인되지 않는 작업공간에서는 실행하지 않습니다.
- 명령은 실행 직전에 대상을 다시 대조합니다. 누른 뒤 선택이나 활성 워크트리가 바뀌었으면 실행하지 않고 다시 누르라고 알립니다.
- Orca의 `workspace.list`는 경로가 1,024자를 넘는 행을 빼고 `truncated`로 답합니다. 이때는 활성 대상을 추측하지 않으며, 이미 실행 중인 인스턴스는 목록에서 조회와 중지만 지원합니다.
- 상태 홈은 worker가 하나로 정해 조회와 CLI 실행에 함께 씁니다. Orca는 부모 셸의 임의 환경 변수를 worker에 넘기지 않으므로, 터미널에서 `OTR_HOME`을 바꿔 쓰더라도 Orca 데스크톱에서는 기본 `~/.orca-tomcat-runner`를 씁니다.
- CLI는 설정의 `cliPath`, 비어 있으면 이 저장소의 `bin/`에서 찾습니다. Node는 설정의 `nodePath`를 쓰고, 비어 있으면 `PATH`, `C:\Program Files\nodejs` 순서로 찾습니다.
- 자식 환경 변수 전달: 대상 프로젝트의 경로 4개(`OTR_TOMCAT_HOME` 등), HTTP 포트 대역(`OTR_HTTP_PORT_RANGE`, 단 `stop`·`remove`는 중지·정리가 잘못된 포트 설정에 막히지 않도록 항상 빈 값 전달), `OTR_SETTINGS_PROJECT`를 CLI 호출에 넘기며, 빈 값도 명시해 Orca 부모 환경의 같은 변수가 CLI에 닿지 않게 합니다. 운영 DB 접속(`OTR_PROD_DATABASES`)은 패널에서 두 단계 확인한 운영 `start`·`restart`에만 넘기고, 그 밖에는 빈 값을 넘깁니다. 모든 DB 정책 명령에는 전체 프로젝트 운영 지문 합집합(`OTR_PROD_FINGERPRINTS`)을, 패널에서 누른 `start`·`restart`·`sync`에는 일회용 패널 표(`OTR_PANEL_LAUNCH`)를 함께 넘깁니다(확인 토큰 `runner.prodArmed`는 열린 패널에만 발급, 60초·1회용). 경로·HTTP 포트 대역·운영 접속이 바뀌면 `doctor`를 다시 실행합니다.
- CLI 버전 호환: DB 정책 명령(`doctor`·`start`·`restart`·`sync`)에는 `--db-lists`를 붙여 이를 모르는 이전 CLI를 `INVALID_ARGUMENT`로, `erp-ggfac`·`erp-dcode`를 모르는 이전 CLI를 `UNSUPPORTED_YET`으로 걸러내며 패널은 `cliPath` 갱신을 안내합니다. `stop`·`remove`에는 붙이지 않으며, `remove`를 모르는 이전 CLI는 `INVALID_ARGUMENT`로 거절됩니다. 새 CLI가 쓴 `state.json`(`dbMode` 포함)은 이전 CLI가 읽지 못하므로 새 CLI로 띄운 인스턴스는 새 CLI로 중지하세요.

### 플러그인 파일 구성

- `plugin/orca-plugin.json` — 매니페스트. 최소 권한 4개(`workspace:read`·`settings:own`·`storage:own`·`secrets:own`)와 설정 21칸(프로젝트별 6칸 × 3 + 공통 3칸)을 선언합니다(`secrets:own`이 없던 이전 버전에서 올리면 Orca가 권한 승인을 한 번 더 묻습니다).
- `plugin/src/worker.ts` — 오케스트레이션 진입점. `monitor.ts`(상태 조회·폴링), `actions.ts`(명령·오래된 요청 차단·확인 토큰), `db-preview.ts`(기동 전 DB 진단), `environment-view.ts`(실행 환경 점검 표시), `settings-store.ts`(프로젝트별 설정·보관함 읽기·예전 키 이전·저장), `db-lines.ts`(운영 DB 가린 요약·지문 파일), `output-mask.ts`(표시 문자열 가림 관문), `budget.ts`(전송량 제한), `workspace-tracker.ts`·`workspace-key.ts`(로컬 ERP 작업트리 추적·키), `state-reader.ts`, `status-bar.ts`, `open-panel.ts`
- `plugin/src/contract.ts` — CLI `--json` 및 `state.json` v1 단일 원천 계약(무의존)
- `plugin/src/projects.ts` — 패널·worker 공용 프로젝트 목록(`erp-gg`·`erp-ggfac`·`erp-dcode`), 설정·보관함 키, 예전 키 정리 목록
- `plugin/src/settings-format.ts` · `plugin/src/settings-transfer.ts` — 패널·worker 공용 설정 줄 형식·검증·비밀번호 제거 및 내보내기·가져오기·미리보기 차이 계산
- `plugin/src/adapter/` — CLI·`orca.exe` 경로 탐색, 허용 명령 목록, 자식 환경 변수, 실행
- `plugin/src/panel.tsx` · `plugin/src/protocol.ts` — 선언형 패널과 패널 ↔ worker 계약

---

## 지원 범위

- **ERP:** `erp-gg` · `erp-ggfac` · `erp-dcode` 세 프로젝트를 기동합니다. 그 밖의 폴더는 `UNSUPPORTED_WORKSPACE`입니다. 작업트리는 `settings.gradle`의 `rootProject.name`과 `src/main/webapp/WEB-INF/web.xml`·`gradle/wrapper/gradle-wrapper.jar`로 판정합니다.
  - **`erp-gg` (S-Framework 3.1.0) · `erp-ggfac` (S-Framework 3.2.1):** 구조가 같아 같은 JVM 속성(`-Dsfw.profile=local`, `-Dgg.role=web`)으로 띄웁니다.
  - **`erp-dcode` (S-Framework 1.0):**
    - **JVM 속성:** `-Ddcode.role=web`만 넘깁니다(`-Dsfw.profile`은 쓰지 않습니다).
    - **인스턴스 복사본 경로 치환(7곳, 원본 작업트리 불변):** `start`·`sync`가 원본 작업트리를 건드리지 않고 인스턴스 복사본(`<app>`)의 7곳만 치환해 배포합니다. `WEB-INF/web.xml`의 `FrameworkFilter` `config` `init-param`은 `<app>/WEB-INF/`로, `WEB-INF/config/sfw_conf.xml`의 `WORK_DIR`(`<app>/WEB-INF/xfw/`), `SERVER_DIR`·`SERVER_DOC_DIR`·`ATTCH_DIR`(`<app>`), `REPORT_DIR`(`<app>/report/`), `UPLOAD_DIR`(`<app>/upload/`)은 일반 경로에서 CDATA를 유지한 채 인스턴스 경로로 바꿉니다. 경로에 `]]>`가 포함된 경우에는 S-Framework 1.0 DOM 로더가 전체 값을 읽도록 분할 CDATA 대신 단일 일반 텍스트 노드로 씁니다. 7곳 중 빠졌거나 중복된 항목이 있으면 `RENDER_FAILED`로 막으며, `doctor`도 파일 쓰기 없이 메모리에서 사전 점검하고 패널은 파일·항목별 안내를 보입니다.
    - **`sync` 보호:** `erp-dcode`에서는 `syncWebapp`이 `WEB-INF/web.xml`도 건너뛰어(`ignore`) 원본의 고정 경로가 치환본을 덮어쓰지 않으며, `start`·`sync` 모두 치환한 `web.xml`과 `sfw_conf.xml`을 배포합니다.
    - **`log/` 폴더:** `writeCatalinaBase`가 `<instance>/logs/`와 함께 `<instance>/log/` 폴더도 만들어 `log4j.properties`(`./log/application.log`, `./logs/*.log`)가 인스턴스 폴더 안에 기록되도록 합니다.
    - **기동 실패 감지:** `analyzeLogs`가 S-Framework 1.0 `FrameworkFilter.init()`이 삼키는 기동 실패(`ERROR: FRAMEWORK LOADING PROCESS`, `sfw_conf.xml`·`log4j.properties`의 `FileNotFoundException`, `log4j:ERROR Could not read configuration file`, `FrameworkFilter.init`·`SFWEngin.StartEngine` 스택 프레임이 함께 찍힌 XML/IO 예외)를 `CONTEXT_FAILED`로 감지합니다. 단, `ConnectionWrapper`에서 발생한 등록 보조 JNDI의 순수 `NameNotFoundException`(이를 감싼 `NamingException` 포함)은 `CONTEXT_FAILED`에서 제외하고 기존 보조 JNDI 경고(`degraded`)로 처리합니다.
- **운영체제:** Windows 로컬 디스크의 작업트리만 다룹니다. 원격·WSL 작업공간은 플러그인에서 실행하지 않습니다.
- **DB:** 운영 접속과 판정 가능한 개발 접속은 Oracle `host:port:SID` 형식만 지원합니다. 그 밖의 형식(`MSSQL_TEST`, `DUZON_ACTION` 등 비-Oracle 접속 포함)은 운영 지문과 같은 대상이 보일 때만 막고 나머지는 경고 후 개발로 봅니다(MSSQL 운영 DB는 Oracle 운영 지문으로 막을 수 없습니다).
- **QA 봇 자동 기동 범위:** `erp-gg` · `erp-ggfac` · `erp-dcode` 세 프로젝트 모두 로컬 QA에서 QA 봇이 별도 승인 없이 Tomcat Runner로 기동하고 직접 켠 인스턴스만 종료합니다. 외부 시스템 연동 E2E는 계속 owner 승인이 필요합니다(owner 결정 2026-12-10).

---

## 저장소 구성

- `bin/` · `src/` — 독립 CLI 런처 (`orca-tomcat-runner`, Node.js 24, 외부 런타임 의존성 0)
- `plugin/` — 독립 무빌드 Orca 로컬 dev 플러그인 (`id: "tomcat-runner"`, `ui: "components"`, `execution: "trusted-worker"`)
  - `plugin/src/contract.ts` — CLI `--json` 및 `state.json` v1 단일 원천 계약
- `test/` — 단위·픽스처·보안 지킴이 테스트 (`node --test`)
  - `test/e2e/erp-gg-smoke.mjs` — 실제 `erp-gg` 워크트리로 돌리는 수동 E2E
- `docs/` — 상세 문서(`getting-started.md`, `security-and-prod-mode.md`, `cli-and-plugin.md`) 및 그림. `docs/diagrams/`의 HTML이 원본이고 `docs/images/`의 SVG는 거기서 내보낸 것입니다.

---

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

E2E는 실제 Tomcat을 띄우고 개발 DB 설정을 씁니다. 깨끗한 임시 워크트리에서만 실행하세요. `config.json`·`prod-fingerprints.json`(운영 지문, 없으면 CLI 직접 실행이 막힘)만 복사한 임시 `OTR_HOME`을 쓰므로 실제 인스턴스는 건드리지 않습니다.
