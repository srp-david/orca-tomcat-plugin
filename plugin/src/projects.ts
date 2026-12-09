import { ERP_TYPES, isErpType, type ErpType } from "./contract.ts";
import { EDITABLE_KEYS, type EditableKey } from "./settings-format.ts";

/**
 * 프로젝트마다 따로 두는 설정과 보관함 키. node 모듈을 쓰지 않아 패널과 worker가 함께 쓴다.
 *
 * 설정은 `<프로젝트>.<칸>`(예: `erp-ggfac.devDatabases`)에 둔다. 여러 프로젝트를 지원하기 전의 전역 칸(`tomcatHome`,
 * `devDatabases`, `prodDatabases` 등)은 erp-gg의 값이라, worker가 처음 읽을 때 erp-gg 칸으로 옮기고 비운다.
 * 운영 비밀번호는 보관함 키 `prodPasswords.<프로젝트>`에 둔다. 예전 키 `prodPasswords`도 erp-gg 몫으로 옮긴다.
 */
export const PROJECTS = ERP_TYPES;
export type Project = ErpType;

/** 팀 파일·config.json·예전 전역 설정이 속하는 프로젝트 */
export const LEGACY_PROJECT: Project = "erp-gg";

export const isProject = isErpType;

export function settingKey(project: Project, field: EditableKey): string {
  return `${project}.${field}`;
}

/** 예전 전역 설정 키. 칸 이름과 같다. */
export const LEGACY_KEYS: readonly EditableKey[] = EDITABLE_KEYS;

export function passwordsKey(project: Project): string {
  return `prodPasswords.${project}`;
}

export const LEGACY_PASSWORDS_KEY = "prodPasswords";

/** 알아보지만 아직 기동하지 않는 프로젝트와 그 까닭. 패널 선택기에 보이되 고를 수 없게 둔다. */
export const UNSUPPORTED_PROJECTS: Readonly<Record<string, string>> = {
  "erp-dcode": "아직 지원하지 않음(다음 단계) · S-Framework 1.0 설정 치환이 필요합니다",
};

/** 프로젝트별 값을 담는 객체를 만든다. */
export function perProject<T>(make: (project: Project) => T): Record<Project, T> {
  return Object.fromEntries(PROJECTS.map((project) => [project, make(project)])) as Record<Project, T>;
}
