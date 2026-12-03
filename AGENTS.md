# AGENTS.md

이 저장소(`orca-tomcat-runner`)는 로컬 ERP 개발용 격리 Tomcat CLI 런처(1안)와 Orca 로컬 dev 플러그인(3안)을 함께 관리한다.

## 핵심 규칙
- **외부 런타임 의존성 0개 목표:** Node.js 24 내장 API만 사용한다.
- **단일 원천 계약:** `plugin/src/contract.ts`가 `state.json` 및 CLI `--json` v1 스키마의 단일 원천이다. `plugin/` 내부에서 `..`로 루트 밖 파일을 참조하지 않는다(Orca 2,000-entry/50MiB·경계 제한 준수).
- **민감정보 커밋 금지:** 실제 DB 호스트·IP·SID·계정·비밀번호·토큰은 코드·문서·테스트 픽스처에 절대 넣지 않는다. 모든 DB 테스트는 가짜 호스트/계정 픽스처를 사용한다.
- **원본 ERP 저장소 보호:** 대상 ERP 저장소의 Git 추적 파일·체크아웃·메인 checkout을 수정하지 않는다.
- **Windows 실행 안전:** `child_process` 호출에서 `shell: true`를 쓰지 않는다. Gradle은 Temurin 17 `java.exe -jar gradle/wrapper/gradle-wrapper.jar`로, Tomcat은 JDK 8 `java.exe` + `org.apache.catalina.startup.Bootstrap`으로 직접 기동한다.
- **검증 명령:** `node --test test/*.test.ts` (플러그인 단계 이후 `orca plugin validate ./plugin`, `orca plugin test ./plugin`, `orca plugin check ./plugin` 추가).
