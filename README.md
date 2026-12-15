<h1 align="center">orca-tomcat-runner</h1>

<p align="center">
  <a href="https://github.com/srp-david/orca-tomcat-plugin/releases"><img src="https://img.shields.io/badge/Releases-GitHub-2563eb?style=flat-square&logo=github" alt="GitHub Releases" /></a>
  <img src="https://img.shields.io/badge/OS-Windows-0078D6?style=flat-square" alt="Windows" />
  <img src="https://img.shields.io/badge/Node.js-24%2B%20%C2%B7%20Zero%20Deps-339933?style=flat-square" alt="Node.js 24+ Zero Deps" />
  <img src="https://img.shields.io/badge/ERP-erp--gg%20%C2%B7%20erp--ggfac%20%C2%B7%20erp--dcode-4f46e5?style=flat-square" alt="ERP Projects" />
  <img src="https://img.shields.io/badge/Orca-Local%20Plugin-0ea5e9?style=flat-square" alt="Orca Local Plugin" />
</p>

<h2 align="center">IntelliJ 없이, 작업트리마다 격리된 로컬 Tomcat 7.</h2>

<p align="center">
  로컬 ERP(<code>erp-gg</code> · <code>erp-ggfac</code> · <code>erp-dcode</code>) 작업트리마다 독립된 <code>CATALINA_BASE</code>를 만들어 빌드·기동·동기화·중지를 한 번에 처리하는 무의존성 CLI와 Orca 플러그인입니다.<br />
  원본 작업트리를 오염시키지 않고 여러 브랜치를 동시에 띄우며, 전 프로젝트 운영 DB 지문 가드로 실수 접속을 사전에 차단합니다.
</p>

<h3 align="center">
  <a href="#시작하기">빠른 시작</a> ·
  <a href="#주요-기능">주요 기능</a> ·
  <a href="#상세-문서">상세 문서</a> ·
  <a href="https://github.com/srp-david/orca-tomcat-plugin/releases">릴리스 →</a>
</h3>

<p align="center">
  <img src="docs/images/instance-layout.svg" alt="원본 작업트리, DB 가드, 인스턴스 폴더, Tomcat JVM의 관계" width="820" />
</p>

---

## 주요 기능

<table>
  <tr>
    <td width="46%" valign="top">
      <h3>Orca 4탭 패널 UI</h3>
      <p>
        Orca 사이드바 패널의 <strong>실행 · 인스턴스 · 설정 · 공유</strong> 4개 탭에서 기동, 빠른 동기화, 삭제된 작업트리 인스턴스 정리, 팀원 설정 공유까지 한 화면에 처리합니다.
        <code>실행</code> 탭은 작업트리별 DB 사전 진단과 한국어 오류 가이드를 버튼 위에 바로 보여 주며, <code>설정</code> 탭의 운영 DB·고급 경로·HTTP 포트 대역 구역은 문제가 없으면 깔끔하게 접혀 있습니다.
      </p>
      <p><a href="docs/cli-and-plugin.md#orca-플러그인-plugin">패널·동작 상세 보기 →</a></p>
    </td>
    <td width="54%" valign="middle">
      <img src="docs/images/plugin-architecture.svg" alt="패널·상태바, worker 모듈, CLI, 인스턴스 상태의 관계" width="100%" />
    </td>
  </tr>
  <tr>
    <td width="46%" valign="top">
      <h3>3개 ERP 통합 &amp; 작업트리별 격리</h3>
      <p>
        <code>erp-gg</code>(S-Framework 3.1.0) · <code>erp-ggfac</code>(S-Framework 3.2.1)과 <code>erp-dcode</code>(S-Framework 1.0)를 하나의 런처에서 지원합니다.
        작업트리마다 <code>~/.orca-tomcat-runner/instances/&lt;해시 12자&gt;/</code>와 포트를 분리해 원본 Git 파일·<code>context.xml</code>을 건드리지 않고 여러 브랜치를 동시에 실행합니다.
      </p>
      <p><a href="docs/cli-and-plugin.md#지원-범위">프로젝트별 지원 범위 보기 →</a></p>
    </td>
    <td width="54%" valign="top">
      <ul>
        <li><strong>원본 무오염:</strong> 링크/정션 없이 복사 배포, 원본 <code>META-INF/context.xml</code> 불변</li>
        <li><strong>포트 자동 격리 &amp; 직접 설정:</strong> HTTP 기본 <code>18080~18179</code>(<code>erp-gg</code> <code>18080~18109</code> · <code>erp-ggfac</code> <code>18110~18139</code> · <code>erp-dcode</code> <code>18140~18169</code> — 같은 <code>/hypertexERP/</code> 경로의 브라우저 캐시·<code>sessionStorage</code> 격리, <code>설정</code> 탭 <strong>HTTP 포트 대역 (고급)</strong> 또는 <code>OTR_HTTP_PORT_RANGE</code>로 범위·단일 포트 직접 지정 가능) · Shutdown <code>18500~18599</code> · JDWP <code>15005~15104</code> (모두 <code>127.0.0.1</code> 바인드)</li>
        <li><strong><code>erp-dcode</code> 자동 치환:</strong> 인스턴스 복사본의 <code>web.xml</code>·<code>sfw_conf.xml</code> 7곳 경로만 치환하고 <code>log/</code> 폴더 생성</li>
        <li><strong>QA 봇 지원:</strong> 3개 프로젝트 모두 로컬 QA에서 별도 승인 없이 자동 기동·종료</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="46%" valign="top">
      <h3>운영 DB 자동 차단 + 2단계 조회 모드</h3>
      <p>
        기동 전 작업트리 DB 설정을 모든 프로젝트 운영 DB 지문(SHA-256 합집합)과 대조해 일치하면 JVM 기동 전에 <code>PROD_DB_BLOCKED</code>로 차단합니다.
        운영 데이터 확인이 꼭 필요할 때만 OS 키링 보관함(<code>secrets:own</code>)과 패널 2단계 확인(60초)으로 임시 조회 모드를 켤 수 있으며, 모든 출력은 CLI·worker 2중 관문으로 마스킹합니다.
      </p>
      <p><a href="docs/security-and-prod-mode.md">보안·DB 가드·남은 위험 보기 →</a></p>
    </td>
    <td width="54%" valign="top">
      <ul>
        <li><strong>전 프로젝트 지문 가드:</strong> 다른 프로젝트 운영 DB를 가리켜도 차단, 지문 0건이면 CLI·에이전트 직접 기동 차단</li>
        <li><strong>평문 비밀번호 0건:</strong> OS 키링(<code>prodPasswords.&lt;프로젝트&gt;</code>)에만 보관, 설정 파일·내보내기·출력 미포함</li>
        <li><strong>일부만 운영 허용:</strong> 지정한 Resource만 운영으로 치환하고 나머지는 개발 DB 유지</li>
        <li><strong>자동 정리:</strong> 중지·실패·재기동 전 인스턴스의 운영 <code>hypertexERP.xml</code> 즉시 삭제</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="46%" valign="top">
      <h3>증분 빌드 &amp; 빠른 동기화</h3>
      <p>
        화면·JSP·XML·쿼리 등 <code>src/main/webapp</code> 파일만 수정했다면 <code>sync</code>로 실행 중인 JVM을 유지한 채 1~2초 만에 반영합니다.
        Java 클래스나 JAR가 바뀐 경우에만 <code>restart</code>로 Gradle 증분 빌드 후 재기동하며, <code>upload/</code>·<code>doc/</code> 등 런타임 폴더는 <code>seed</code> 정책으로 보호합니다.
      </p>
      <p><a href="docs/cli-and-plugin.md#동기화와-다시-시작-sync--start-스테이징-정책">스테이징·기동 흐름 보기 →</a></p>
    </td>
    <td width="54%" valign="middle">
      <img src="docs/images/start-flow.svg" alt="start 명령의 단계: DB 가드, 포트 할당, Gradle 빌드, 배포 복사, Tomcat 설정 작성, JVM 기동, 준비 확인" width="100%" />
    </td>
  </tr>
</table>

---

## 시작하기

> **준비물:** `Windows` · `Node.js 24+` · `JDK 8` (Tomcat) · `JDK 17` (Gradle) · `Tomcat 7` · `WebSquare 홈`

### 1단계 · 저장소 받기 & Orca 로컬 플러그인 불러오기

```powershell
git clone https://github.com/srp-david/orca-tomcat-plugin.git
orca plugin dev load .\orca-tomcat-plugin\plugin
```

`trusted-worker` 플러그인이므로 첫 실행 시 허용할 권한과 `fingerprint`를 출력하며 승인을 요구합니다. 출력된 `fingerprint`를 넣어 한 번 더 실행해 승인하면 활성화됩니다.

```powershell
orca plugin dev load .\orca-tomcat-plugin\plugin --approve <출력된 fingerprint>
```

> **업데이트:** 저장소에서 `git pull`하면 Orca가 자동으로 재로드합니다. 버전이나 권한이 바뀌어 재승인이 필요할 때는 `orca plugin dev reload .\orca-tomcat-plugin\plugin --approve <fingerprint>`를 실행하세요.

### 2단계 · 개발용 `context.xml` 배치 & 운영 DB 목록 가져오기

1. 각 프로젝트(`erp-gg` · `erp-ggfac` · `erp-dcode`) **메인 checkout**의 `src/main/webapp/META-INF/context.xml`에 팀의 개발용 `context.xml`을 넣습니다(Orca 새 작업트리 생성 시 `.worktreeinclude`로 자동 복사).
2. Tomcat 패널 **공유** 탭 → **가져오기**에 팀에서 받은 운영 DB 접속 JSON을 붙여넣고 저장합니다(비밀번호는 포함되지 않음).
3. 운영 조회 모드가 필요한 경우에만 **설정** 탭에서 프로젝트별 운영 비밀번호를 OS 키링 보관함에 입력합니다.

### 3단계 · 작업트리 선택 후 기동

1. Tomcat 패널 **실행** 탭에서 작업트리를 고르고 **기동**을 누릅니다.
2. Tomcat 7 · JDK 8 · JDK 17 · WebSquare 홈(`.run/WEB.run.xml`)은 자동 탐지되며, 잡히지 않는 경로만 **설정** 탭의 **실행 경로 (고급)**에 절대 경로로 지정하면 됩니다. PC에서 기본 HTTP 포트가 다른 프로그램과 겹치거나 고정 포트가 필요하면 **설정** 탭의 **HTTP 포트 대역 (고급)**에서 프로젝트별로 범위(`8082-8090`)나 단일 포트(`8082`)를 지정할 수 있습니다.

> [!NOTE]
> **MSSQL 등 비-Oracle DB 주의:** 비-Oracle 접속(`MSSQL_TEST`, `DUZON_ACTION` 등)은 Oracle `host:port:SID` 운영 지문으로 차단되지 않으므로, 작업트리 `context.xml`·`sfw_conf.xml`은 반드시 개발용 접속만 유지하세요.
>
> 초기 설정 상세, `config.json`, 경로 자동 탐지 규칙과 CLI 단독 빠른 시작은 [초기 설정 및 공유 가이드](docs/getting-started.md)를 참고하세요.

---

## CLI 요약

Orca 없이 터미널에서도 동일한 CLI를 직접 실행할 수 있습니다(`--json` 지원, 종료 코드 `0` 성공 / `1` 실패 / `2` 인자 오류).

| 명령 | 역할 |
|---|---|
| `doctor` | 작업트리 종류·경로 4개·HTTP 포트 대역·운영 지문·`context.xml`·DB 가드 사전 점검 (Tomcat 미기동) |
| `start` | DB 가드 확인 → Gradle 빌드 → 인스턴스 복사 → Tomcat 7 기동 및 준비 확인 |
| `sync` | 실행 중인 JVM 유지한 채 `src/main/webapp` 화면·JSP·쿼리 파일만 빠르게 동기화 |
| `restart` | 프로젝트 대역 내 비어 있는 직전 포트(사용 중·대역 밖이면 대역 첫 빈 포트로 할당)·디버그·`--context-xml` 설정으로 중지 후 재빌드·재기동 |
| `stop` | PID·실행경로·`-Dotr.instance`·리스너 소유권 검증 후 정상 종료 (`--id` 지원) |
| `status` | 현재 작업트리 또는 `--all` 전체 인스턴스 상태 조회 |
| `remove` | 작업트리가 삭제되고 중지된 인스턴스 폴더(`--id <hash>`) 안전 정리 |

```powershell
node <저장소>/bin/orca-tomcat-runner.mjs doctor --workspace <ERP 작업트리>
node <저장소>/bin/orca-tomcat-runner.mjs start  --workspace <ERP 작업트리>
node <저장소>/bin/orca-tomcat-runner.mjs sync   --workspace <ERP 작업트리>
```

전체 옵션(`--port`, `--debug`, `--no-build`, `--foreground`, `--instance`, `--allow-prod` 등)과 Windows Job Object 주의사항은 [CLI 레퍼런스 및 플러그인 가이드](docs/cli-and-plugin.md)에서 확인하세요.

---

## 상세 문서

| 문서 | 다루는 내용 |
|---|---|
| [docs/getting-started.md](docs/getting-started.md) | 팀원 처음 설정 상세, CLI 단독 빠른 시작, 경로 자동 탐지(`.run/WEB.run.xml`), 프로젝트별 설정·예전 값 이전, `config.json`, 설정 내보내기·가져오기(`공유` 탭) |
| [docs/security-and-prod-mode.md](docs/security-and-prod-mode.md) | 안전 원칙, DB 가드 판정표, 운영 DB 조회 모드, CLI·worker 2중 출력 마스킹, 에이전트 보호 범위, 수용된 남은 위험 전체(R10/R11 · 설정 탭 10건 · 지문 지연 · MSSQL 미차단 등) |
| [docs/cli-and-plugin.md](docs/cli-and-plugin.md) | CLI 전체 옵션, `start`/`sync` 스테이징 정책, 삭제된 작업트리 인스턴스 정리, Windows Job Object/`--foreground`, Orca 4탭 패널 상세, `erp-dcode` 지원 범위, QA 봇 자동 기동 범위, 저장소 구성·검증 |

---

## 개발 및 검증

외부 런타임 의존성과 빌드 단계가 없습니다(Node.js 24 내장 API만 사용).

```powershell
node --test test/*.test.ts
orca plugin types ./plugin
orca plugin validate ./plugin
orca plugin test ./plugin
orca plugin check ./plugin
```

`orca plugin types ./plugin`이 생성하는 `plugin/.orca/`는 커밋하지 않습니다. 실제 Tomcat 수동 E2E(`test/e2e/erp-gg-smoke.mjs`)와 저장소 구조는 [docs/cli-and-plugin.md](docs/cli-and-plugin.md#검증)를 참고하세요.
