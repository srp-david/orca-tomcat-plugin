# 초기 설정 및 공유 가이드

[← README로 돌아가기](../README.md) · [보안 및 운영 DB 모드 →](security-and-prod-mode.md) · [CLI 및 Orca 플러그인 →](cli-and-plugin.md)

팀원이 Orca 플러그인이나 CLI로 `orca-tomcat-runner`를 처음 설정할 때 필요한 절차, 프로젝트별 설정과 예전 값 이전 규칙, 경로 자동 탐지 기준, `공유` 탭의 설정 내보내기·가져오기 명세를 정리합니다.

---

## 준비물

Windows 로컬 환경 기준입니다.

- **Node.js 24 이상**
- **JDK 8** (Tomcat 7 JVM 실행용)
- **JDK 17** (Gradle wrapper 실행용)
- **Tomcat 7 설치본** (`CATALINA_HOME`)
- **WebSquare 홈 폴더** (`config/websquare.xml` 포함)

---

## 팀원 처음 설정 (Orca 플러그인)

Orca 플러그인으로 쓰는 팀원 기준입니다. JSON을 손으로 만들 필요는 없습니다.

1. **플러그인 설치:** 저장소를 받고 `plugin/`을 로컬 dev 플러그인으로 불러옵니다. `trusted-worker` 플러그인이라 첫 실행 시 허용 권한과 `fingerprint`를 출력하므로, 출력된 값으로 한 번 더 실행해 승인해야 활성화됩니다.
   ```powershell
   git clone https://github.com/srp-david/orca-tomcat-plugin.git
   orca plugin dev load .\orca-tomcat-plugin\plugin
   orca plugin dev load .\orca-tomcat-plugin\plugin --approve <출력된 fingerprint>
   ```
   이후 업데이트는 저장소에서 `git pull`하면 Orca가 자동 재로드하며, 버전·권한이 바뀌어 재승인이 필요하면 `orca plugin dev reload .\orca-tomcat-plugin\plugin --approve <fingerprint>`를 실행합니다.
2. **팀에서 받은 설정 넣기:**
   - 팀에서 받은 `context.xml`을 각 프로젝트(`erp-gg`, `erp-ggfac`, `erp-dcode`) **메인 checkout**의 `src/main/webapp/META-INF/context.xml`에 넣습니다. 개발 DB를 가리키는 파일이어야 합니다.
   - 운영 DB 접속을 프로젝트마다 적습니다. Tomcat 패널 **설정** 탭 위쪽에서 프로젝트를 고르고 "운영 DB 접속"을 펼쳐 `JNDI이름=host:port:SID|계정`을 한 줄에 하나씩 적은 뒤 비밀번호 칸에 비밀번호를 넣고 저장합니다([운영 DB 조회 모드](security-and-prod-mode.md#운영-db-조회-모드)). 팀에서 내보낸 설정 파일을 받았으면 **공유** 탭의 **가져오기**에 붙여넣어 운영 접속을 한 번에 넣고, 설정 탭에서 비밀번호만 입력하면 됩니다([설정 내보내기·가져오기](#설정-내보내기가져오기-공유-탭)). 여기 적은 운영 DB는 모든 프로젝트의 개발 기동에서 막는 기준이 됩니다(예전 개발 DB 허용 목록은 더 이상 쓰지 않습니다).
3. **경로·HTTP 포트 대역은 필요할 때만 지정:** 실행 탭에서 그 프로젝트의 작업트리를 고르면 설정 탭의 "실행 경로 (고급)"이 경로마다 값과 출처를 보여 줍니다. 경로를 정하지 못하면 실행 탭 카드 위쪽에 안내와 「설정 열기」 버튼이 뜹니다. 그 경로만 설정 탭 "실행 경로 (고급)"에 절대 경로로 넣고 저장합니다. 빈 칸 아래에는 그 작업트리에서 자동 탐지한 경로와 출처(예: `자동 탐지: C:\example\websquare_home (출처: .run/WEB.run.xml)`) 또는 탐지하지 못한 이유가 보입니다. WebSquare 홈은 작업트리의 IntelliJ 실행 설정에서 찾으므로 보통 지정하지 않아도 됩니다. 프로젝트별 HTTP 포트 대역을 바꾸고 싶을 때만 **HTTP 포트 대역 (고급)**에 범위(`8082-8090`)나 단일 포트(`8082`)를 입력하고 저장합니다(비우면 기본 대역: `erp-gg` `18080-18109`, `erp-ggfac` `18110-18139`, `erp-dcode` `18140-18169`).

설정 탭의 값은 Orca 설정 → 플러그인 화면의 Tomcat Runner 설정(`erp-gg · …`, `erp-ggfac · …`, `erp-dcode · …` 칸)과 같은 값이라 어느 쪽에서 고쳐도 같습니다. 그 화면에는 프로젝트마다 운영 DB 접속 → 경로 4개 → HTTP 포트 대역(`erp-gg` 묶음 → `erp-ggfac` 묶음 → `erp-dcode` 묶음, 각 6칸) 다음에 `공통 · …`(상태 확인 간격, CLI 경로, Node.js 경로, 3칸) 순서로 **21칸**이 있습니다. Orca 매니페스트에는 칸을 묶는 속성이 없어 제목 앞머리와 순서로 묶어 보입니다. 운영 비밀번호만 Orca 암호화 보관함에 프로젝트별로 따로 둡니다([운영 DB 조회 모드](security-and-prod-mode.md#운영-db-조회-모드)).

각 프로젝트의 `.worktreeinclude`가 Orca로 새 작업트리를 만들 때 메인 checkout의 `context.xml`을 복사해 줍니다. **이 복사는 Orca로 만든 작업트리에서만 일어납니다.** IntelliJ나 `git worktree`로 만든 작업트리에는 `context.xml`을 직접 넣어야 합니다. 런처는 다른 checkout의 `context.xml`을 대신 쓰지 않습니다.

---

## CLI만 쓰는 빠른 시작

Orca 플러그인 없이 터미널에서 CLI만 쓰는 순서입니다.

1. **설정 준비:** 플러그인 설정에 운영 DB 접속을 적어 두면 플러그인이 `~/.orca-tomcat-runner/prod-fingerprints.json`(운영 지문)을 남깁니다. **운영 접속이 하나도 없으면 운영 DB를 알아볼 기준이 없어 CLI 직접 `start`·`restart`·`sync`는 막힙니다**(`CONFIG_MISSING`, [DB 가드](security-and-prod-mode.md#db-가드)). 경로가 자동으로 잡히지 않으면 `config.json`에 경로를 적습니다([`config.json`](#configjson-cli만-쓸-때-선택)). `config.json`은 `erp-gg` 몫입니다. `erp-ggfac`·`erp-dcode`를 CLI로만 쓰려면 [프로젝트별 설정과 하위 호환](#프로젝트별-설정과-하위-호환)을 보세요.
2. **점검:** 대상 작업트리에서 경로·운영 지문·DB 접속을 점검합니다. Tomcat은 띄우지 않습니다.

   ```text
   node <이 저장소>/bin/orca-tomcat-runner.mjs doctor --workspace <erp-gg · erp-ggfac · erp-dcode 작업트리>
   ```

3. **기동:** 빌드·복사·기동·준비 확인까지 한 번에 합니다. 끝나면 `http://127.0.0.1:<포트>/hypertexERP/` 주소를 알려 줍니다.

   ```text
   node <이 저장소>/bin/orca-tomcat-runner.mjs start --workspace <erp-gg · erp-ggfac · erp-dcode 작업트리>
   ```

4. **확인·중지:** `status`로 상태를 보고, `stop`으로 끕니다.

Node는 `node_modules` 아래의 TypeScript를 실행하지 않으므로 전역 설치 대신 이 저장소의 절대 경로로 실행합니다. 에이전트 도구에서 띄울 때는 먼저 [Windows Job Object와 `--foreground`](cli-and-plugin.md#windows-job-object와---foreground)를 읽어 주세요.

---

## 설정 구조

설정은 성격에 따라 나눠 둡니다. 경로 4개·운영 접속·운영 비밀번호는 **프로젝트마다 따로** 둡니다. 실제 값은 이 저장소에 넣지 않습니다. 아래 폴더는 모두 `~/.orca-tomcat-runner/`(`OTR_HOME`으로 변경) 기준입니다.

| 설정 | 성격 | 두는 곳 |
|---|---|---|
| 운영 DB 접속 | 운영 DB 차단 기준이자 운영 조회 확인용. 프로젝트마다 적음 | 이름·호스트·계정은 패널 설정 탭(= 플러그인 설정 `<프로젝트>.prodDatabases`)에, 비밀번호는 Orca 암호화 보관함(OS 키링)의 `prodPasswords.<프로젝트>`에만 저장합니다(파일 미저장). 모든 프로젝트 접속의 지문 합집합은 `prod-fingerprints.json`에 남습니다 |
| 경로 4개 | 사람·PC·프로젝트마다 다름 | 패널 설정 탭 "실행 경로 (고급)"(= 플러그인 설정 `<프로젝트>.tomcatHome` 등). `erp-gg`는 CLI만 쓰면 `config.json`. 비우면 자동 탐지 |
| HTTP 포트 대역 | PC 충돌 회피·고정 포트용. 프로젝트마다 선택 지정 | 패널 설정 탭 "HTTP 포트 대역 (고급)"(= 플러그인 설정 `<프로젝트>.httpPortRange`, CLI `OTR_HTTP_PORT_RANGE`). 비우면 프로젝트 기본 대역 사용(`공유` 탭 미포함) |
| `context.xml` | 팀 공용. 저장소에 없음 | 작업트리의 `src/main/webapp/META-INF/context.xml` |

---

## 프로젝트별 설정과 하위 호환

- **플러그인 설정 키:** `erp-gg.tomcatHome`처럼 `<프로젝트>.<칸>` 형식입니다. 프로젝트별 칸은 `prodDatabases`·`tomcatHome`·`jdk8Home`·`gradleJdkHome`·`websquareHome`·`httpPortRange` 6개이며, 공통 3개(`pollIntervalSeconds`·`cliPath`·`nodePath`)를 더해 매니페스트에 **21칸**을 선언합니다(`devDatabases` 칸은 폐기, 권한 4개 불변). 패널 설정 탭은 위쪽에서 고른 프로젝트 칸만 보이고 저장도 그 프로젝트 몫만 합니다(기본 선택은 실행 탭의 작업트리 프로젝트).
- **예전 전역 설정·보관함·개발 DB 목록 정리 (owner 결정 2026-12-09):**
  - **전역 설정 칸 → `erp-gg.*`:** 다중 프로젝트 이전의 전역 칸(`tomcatHome`·`jdk8Home`·`gradleJdkHome`·`websquareHome`·`prodDatabases`, 매니페스트 비선언)은 `erp-gg` 몫입니다. worker가 설정을 읽을 때 `erp-gg` 칸이 비어 있으면 예전 값을 복사·재읽기 검증 뒤 예전 칸이 그대로일 때만 비웁니다(이미 같으면 예전 칸만 비움, 실패 시 다음 읽기에서 재시도). 둘 다 값이 다르면 `erp-gg` 칸을 쓰고 설정 탭에 충돌을 알립니다. 예전 값을 가져오려면 `erp-gg` 칸을 비우고 저장합니다(**운영 DB 접속 칸을 비우면 저장된 `erp-gg` 운영 비밀번호도 지워지므로 재입력 필요**). 예전 운영 접속이 미이전·충돌 상태면 `erp-gg` 운영 기동을 막고 예전 값도 운영 지문 합집합에 넣습니다(형식 오류 시 모든 DB 정책 명령 차단).
  - **예전 보관함 키 `prodPasswords` → `prodPasswords.erp-gg`:** 새 키에 사람이 저장한 이름은 유지하고 나머지만 복사본 표시와 함께 합친 뒤, 재읽기 검증과 예전 키 원문 확인을 거쳐 예전 키를 지우고 표시를 걷어 내며 `storage`의 `legacyVaultMigrated`에 완료 기록을 남깁니다(완료 후에는 예전 키를 다시 보지 않음). 완료 전 예전 키가 사라진 복사본은 삭제하고, 완료 기록을 읽지 못하거나 이전이 실패하거나 예전 운영 접속이 미이전·충돌 상태면 `erp-gg` 운영 기동과 비밀번호 저장을 막고 다음에 재시도합니다(다른 프로젝트는 영향 없음). 예전 키 내용이 깨져 있으면 그대로 두고 설정 탭에서 `erp-gg` 비밀번호를 재입력하면 됩니다.
  - **폐기된 개발 DB 허용 목록:** 남은 `<프로젝트>.devDatabases`·`devDatabases` 설정 값은 worker가 읽을 때 화면 안내 없이 빈 문자열로 비웁니다(비우지 못하면 로그만 남기고 다음 읽기에서 재시도, 기동 판정 무관). `allowed-dev-databases.json`과 `config.json`의 `allowedDevDatabases`도 CLI가 기동 판정에 쓰지 않으며(`doctor` 경고로만 알림) 출력 호스트 가림에만 참고합니다(파일 자동 삭제 안 함).
  - 예전 값·보관함 이전 과정에서 수용된 남은 위험(R10·R11 포함)은 [보안 및 운영 DB 모드 — 예전 값·보관함 이전의 남은 위험](security-and-prod-mode.md#예전-값보관함-이전의-남은-위험-owner-결정-2026-12-09)에 정리되어 있습니다.
- **`config.json`·`OTR_*` 환경 변수(하위 호환은 `erp-gg` 기준):**
  - `config.json`(경로)은 `erp-gg`에만 씁니다. `erp-ggfac`·`erp-dcode`는 읽지 않으므로 경로는 그 프로젝트 설정 → 자동 탐지 순서입니다.
  - worker는 대상 작업트리(또는 인스턴스) 프로젝트의 값만 `OTR_TOMCAT_HOME`·`OTR_JDK8_HOME`·`OTR_GRADLE_JDK_HOME`·`OTR_WEBSQUARE_HOME`·`OTR_HTTP_PORT_RANGE`(운영 기동이면 `OTR_PROD_DATABASES`)로 넘기고 `OTR_SETTINGS_PROJECT`에 그 프로젝트를 적습니다. CLI는 작업트리에서 판정한 프로젝트와 다르면 `CONFIG_INVALID`로 멈춥니다.
  - `OTR_SETTINGS_PROJECT` 없이 터미널에서 `OTR_*`를 직접 주면 `erp-gg` 값으로 봅니다. `erp-ggfac`·`erp-dcode`를 CLI로만 쓰려면 `OTR_SETTINGS_PROJECT=erp-ggfac` 또는 `OTR_SETTINGS_PROJECT=erp-dcode`를 함께 지정하세요(예: `OTR_SETTINGS_PROJECT=erp-ggfac OTR_HTTP_PORT_RANGE=8082-8090`).
  - 운영 지문(`OTR_PROD_FINGERPRINTS`, `prod-fingerprints.json`)은 **모든 프로젝트 운영 접속의 합집합**입니다. 한 프로젝트의 작업트리가 다른 프로젝트 운영 DB를 가리켜도 차단하며, 한 프로젝트라도 운영 접속 형식이 틀리면 모든 프로젝트의 DB 정책 명령을 막고 고칠 프로젝트를 알립니다.
  - `start`·`restart`·`doctor`·`sync`의 `--db-lists` 호환 표시를 모르는 이전 CLI는 `INVALID_ARGUMENT`로, `erp-ggfac`·`erp-dcode`를 모르는 이전 CLI는 `UNSUPPORTED_YET`으로 거절하며 패널은 `cliPath` 갱신을 안내합니다.

---

## 경로 설정과 자동 탐지

| 키 | 뜻 | 자동 탐지 위치 |
|---|---|---|
| `tomcatHome` | 함께 쓰는 Tomcat 7 설치본(`CATALINA_HOME`). `bin/bootstrap.jar`·`bin/tomcat-juli.jar`가 있어야 합니다. | `C:\Program Files\Apache Software Foundation\Tomcat 7.*` |
| `jdk8Home` | Tomcat JVM을 띄울 JDK 8(`bin/java.exe`). | `C:\Program Files\Java\jdk1.8*` |
| `gradleJdkHome` | Gradle wrapper를 실행할 JDK 17(`bin/java.exe`). | `~/.jdks/*17*`, `C:\Program Files\Eclipse Adoptium\jdk-17*`, `C:\Program Files\Java\jdk-17*` (폴더에 `release`가 있으면 `JAVA_VERSION`이 17인 것만) |
| `websquareHome` | 원본 WebSquare 홈(`config/websquare.xml` 필요). `config/`·`license/`를 인스턴스마다 복사해 씁니다. | 대상 작업트리 `.run\WEB.run.xml`의 `-DWEBSQUARE_HOME` → `WEBSQUARE_HOME` 환경 변수 (아래 참고) |

경로마다 아래 순서로 정합니다.

1. **플러그인 설정(그 프로젝트 칸):** worker가 `OTR_TOMCAT_HOME`·`OTR_JDK8_HOME`·`OTR_GRADLE_JDK_HOME`·`OTR_WEBSQUARE_HOME` 자식 환경 변수로 CLI에 넘깁니다. 빈 값은 설정하지 않은 것입니다. 터미널에서 CLI를 쓸 때 같은 변수를 직접 줘도 됩니다([프로젝트별 설정과 하위 호환](#프로젝트별-설정과-하위-호환)).
2. **`config.json`(`erp-gg`만):** 같은 이름의 키. 키가 없거나 빈 문자열일 때만 설정하지 않은 것으로 봅니다(`null` 같은 다른 값은 실패). `config.json`이 깨져 읽을 수 없으면 탐지로 넘어가지 않고 실패합니다.
3. **자동 탐지:** 위 위치에서 필수 파일이 있는 폴더를 찾습니다. 정션·디렉터리 링크도 후보로 보고, 같은 설치를 가리키는 별칭은 하나로 칩니다. JDK 17은 `release`가 없으면 이름만으로, 있으면 `JAVA_VERSION`의 주 버전(`17.0.9`·`17-ea`는 17)으로 가립니다. `release`가 있는데 버전을 읽지 못하면 후보가 하나여도 고르지 않습니다.

- 앞 순서에 값이 있으면 그 값이 틀려도 다음 순서로 넘어가지 않고 실패합니다. 잘못 넣은 경로 대신 다른 JDK·Tomcat이 조용히 쓰이지 않게 하려는 것입니다.
- 자동 탐지 후보가 둘 이상이면 고르지 않습니다. `doctor`와 패널이 후보를 보여 주고, 설정에서 지정하라고 안내합니다.
- **WebSquare 홈 자동 탐지:** 설치 폴더를 뒤지지 않고 대상 작업트리의 설정에서 찾습니다. `doctor`·`start`·`restart`가 같은 곳(`src/tool-paths.ts`)에서 탐지하고, 패널은 `doctor` 결과의 출처(`origin`)·실패 이유(`problem`)를 받아 보입니다.
  1. 작업트리 `.run\WEB.run.xml`(IntelliJ 공유 실행 설정)의 속성값에 든 `-DWEBSQUARE_HOME=…`. 큰따옴표로 묶은 값도 읽고, 주석 안의 값은 보지 않습니다. `$PROJECT_DIR$`(작업트리)·`$USER_HOME$`(사용자 폴더) 매크로는 풀고, 다른 매크로가 남으면 실패입니다. 같은 값이 여러 번 있는 것은 괜찮고, 다른 값이 둘 이상이면 고르지 않습니다.
  2. 실행 설정 파일이 없거나 `-DWEBSQUARE_HOME`이 없을 때만 `WEBSQUARE_HOME` 환경 변수.
  - 찾은 값은 절대 경로이고, 폴더가 있고, `config\websquare.xml`이 있어야 씁니다. 실행 설정에 값이 있는데 쓸 수 없거나 파일을 읽지 못하면 환경 변수로 넘어가지 않고 실패합니다. `.idea\workspace.xml`은 보지 않습니다(ERP 저장소들은 `.run\WEB.run.xml`을 Git으로 공유합니다).
- 경로를 정하지 못하면 `start`·`restart`는 `CONFIG_MISSING`(찾지 못함·후보 여럿) 또는 `CONFIG_INVALID`(값이 틀림)로 멈춥니다. 경로는 모두 절대 경로여야 합니다.

---

## `config.json` (CLI만 쓸 때, 선택)

CLI만 쓰는 사람은 예전처럼 `~/.orca-tomcat-runner/config.json`에 경로를 둘 수 있습니다. 파일이 없어도 됩니다. 예전 `allowedDevDatabases` 키가 남아 있어도 쓰지 않습니다.

```json
{
  "schemaVersion": 1,
  "tomcatHome": "C:\\Program Files\\Apache Software Foundation\\Tomcat 7.0",
  "jdk8Home": "C:\\Program Files\\Java\\<jdk1.8>",
  "gradleJdkHome": "C:\\Users\\<user>\\.jdks\\<temurin-17>",
  "websquareHome": "C:\\<path>\\websquare_home"
}
```

인스턴스는 `~/.orca-tomcat-runner/instances/<워크트리 해시 12자>/`에 만들고 `state.json`에 상태를 기록합니다. shutdown 토큰은 그 폴더의 `conf/server.xml`과 `shutdown.secret`에만 있습니다.

---

## 설정 내보내기·가져오기 (공유 탭)

팀원에게 프로젝트별 운영 DB 접속 목록을 나눠 줄 때 씁니다. Tomcat 패널 **공유** 탭(설정 탭 오른쪽)에 있습니다.

- **넣는 것:** 운영 DB 접속 항목(JNDI 이름·호스트·포트·SID·계정)만 넣습니다. **운영 비밀번호, 경로 4개(Tomcat·JDK 8·JDK 17·WebSquare 홈), HTTP 포트 대역(`httpPortRange`)은 포함되지 않습니다.** 보관함의 비밀번호, 설정 글에 남은 예전 형식(`…|계정|비밀번호`)·주석 줄의 비밀번호, 주석 줄도 넣지 않습니다. 비밀번호는 각자 보관함에 두고, 경로와 포트 대역은 PC마다 다르기 때문입니다.
- **내보내기:** "내보낼 프로젝트"에서 전체 프로젝트 또는 프로젝트 하나를 고르고 **내보내기**를 누르면 Orca 저장 창이 열립니다. 저장된 값으로 만들고, 저장하지 않은 편집이 있으면 포함되지 않는다고 알립니다. 운영 접속이 없는 프로젝트는 빼고, 형식이 틀린 프로젝트는 이유(줄 번호)와 함께 뺍니다. 남는 것이 없으면 파일을 만들지 않습니다. 플러그인은 저장 경로를 알 수 없어 제안한 파일 이름(`tomcat-runner-settings-all.json`, `tomcat-runner-settings-<프로젝트>.json`)만 보입니다.
- **내용 보기(메신저로 보내기):** Orca 패널 API에는 클립보드가 없어 「내용 복사」 대신 **내용 보기**를 둡니다. 누르면 「내보내기」가 저장하는 것과 글자 그대로 같은 내용이 패널 안 칸에 보이고, 칸을 눌러 모두 선택(Ctrl+A)해 복사하면 메신저로 붙여 보낼 수 있습니다. **내용 닫기**로 닫고, 보인 내용은 어디에도 기억하지 않습니다. 받은 쪽은 그 글을 그대로 가져오기에 붙여넣으면 됩니다.
- **가져오기:** 받은 파일을 텍스트 편집기로 열어 내용을 모두 복사한 뒤 **가져오기**를 펼쳐 입력 칸에 붙여넣고 **미리보기**를 누릅니다. Orca 플러그인 패널 API에는 파일 열기 창이 없어(저장 창 `files.saveAs`만 있음) 붙여넣기로 가져옵니다.
  - 미리보기는 프로젝트별로 JNDI 이름마다 **새로 생김·바뀜·그대로·지워짐**과, 저장하면 지워질 보관함 비밀번호를 보입니다. 미리보기만으로는 설정·보관함·운영 지문이 바뀌지 않습니다.
  - 미리보기 안의 **확인하고 저장**을 눌러야 저장하고, **취소**로 닫을 수 있습니다. 저장은 설정 탭 저장과 같은 저장 토큰(그 패널에만 보냄)으로만 되므로 `orca plugin dev request`로 `runner.importSettings`를 불러도 저장되지 않습니다.
  - 파일에 있는 프로젝트는 운영 접속 목록 전체를 파일의 목록으로 **바꿉니다**(합치지 않습니다). 그래서 지금 설정에만 있는 이름은 지워집니다. 파일에 없는 프로젝트와 경로 4개는 그대로입니다. 접속 대상(호스트·포트·SID·계정)이 같은 이름의 보관함 비밀번호는 남고, 대상이 바뀌거나 빠진 이름의 비밀번호는 지웁니다. 주석 줄은 남지 않습니다.
  - worker가 붙여넣은 원문을 같은 규칙으로 다시 검사합니다. 미리보기 뒤 다른 화면에서 해당 프로젝트 운영 접속이 바뀌었거나 예전 비밀번호를 아직 옮기지 못한 프로젝트가 하나라도 있으면 저장하지 않습니다. 쓰는 도중 실패하면 일부만 저장됐을 수 있음을 프로젝트와 함께 알립니다. 모두 저장한 뒤 설정 재읽기에 실패하면 성공으로 알리지 않고 운영 지문이 아직 갱신되지 않았을 수 있음을 안내하므로 이때는 Orca를 다시 시작하세요.
  - 저장 뒤에는 "운영 비밀번호는 각자 설정 탭에서 입력하세요"가 보이고, 비밀번호가 없는 운영 접속은 비밀번호 칸에 **없음**으로 보입니다. 운영 지문 파일은 가져온 접속을 포함한 모든 프로젝트의 합집합으로 다시 씁니다.
  - **거절하는 내용:** 64 KiB(UTF-8) 초과(정규화 기준 포함), JSON 아님, `format`·`version` 불일치, 알 수 없는 프로젝트·필드, 비밀번호성 필드(`password`·`pwd`·`pw`·`secret`·`token`·`비밀번호`·`암호` 등, 대소문자·깊이 무관), 칸에 끼운 `|` 뒤 값(예전 형식 비밀번호), 운영 접속이 빈 프로젝트, 칸 형식 오류(운영 접속 줄과 같은 규칙), 같은 프로젝트 내 중복 JNDI 이름. 오류 안내에는 프로젝트·칸 이름·항목 번호만 싣고 값(호스트·계정·비밀번호)은 싣지 않으며, 거절한 내용은 저장소·설정·로그에 남기지 않습니다. 미리보기 중인 정규 JSON만 패널 재열기 복원용으로 임시 보관하며, 다시 열면 최신 설정으로 재검사하고 저장·취소·거절 시 비웁니다.
- **파일 모양(형식 버전 1):**

  ```json
  {
    "format": "orca-tomcat-runner.settings",
    "version": 1,
    "projects": {
      "erp-gg": {
        "prodDatabases": [
          { "name": "HYPERTEXERP", "host": "prod-db.fake.example", "port": 1521, "sid": "PROD1", "username": "fake-u" }
        ]
      }
    }
  }
  ```
