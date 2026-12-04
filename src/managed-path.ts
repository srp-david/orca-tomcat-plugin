import fs from "node:fs";
import path from "node:path";
import { OtrError } from "./errors.ts";

function isLink(target: string): boolean {
  return fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink() === true;
}

function rejectLinkAt(target: string, message: string): void {
  if (isLink(target)) throw new OtrError("STAGING_FAILED", message, { path: target });
}

/** 잠금이나 상태를 쓰기 전에 부른다. 링크된 홈에 쓰면 이후 검사가 실패해도 밖의 폴더가 이미 바뀐다. */
export function assertManagedRoots(home: string, id?: string): void {
  const instances = path.join(home, "instances");
  for (const root of [home, instances, ...(id === undefined ? [] : [path.join(instances, id)])]) {
    rejectLinkAt(root, "OTR_HOME이나 인스턴스 폴더가 링크여서 아무것도 쓰지 않았습니다.");
  }
}

export function resolveUnlinkedPath(root: string, ...segments: string[]): string {
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    rejectLinkAt(current, "원본 폴더가 링크여서 배포하지 않습니다.");
  }
  return current;
}

function isInside(directory: string, target: string): boolean {
  const relative = path.relative(directory, target);
  return relative !== "" && relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative);
}

/** 인스턴스 폴더 안의 링크는 따라가지 않고 링크만 지운다. 밖의 파일에 쓰거나 지우지 않기 위해서다. */
export function removeLink(instanceDir: string, target: string): void {
  const parent = path.dirname(target);
  if (!isInside(instanceDir, target)) {
    throw new OtrError("STAGING_FAILED", "인스턴스 폴더 밖의 경로는 지우지 않습니다.", { path: target });
  }
  if (!fs.existsSync(parent)) return;
  const realRoot = fs.realpathSync.native(instanceDir);
  const realParent = fs.realpathSync.native(parent);
  if (realParent !== realRoot && !isInside(realRoot, realParent)) {
    throw new OtrError("STAGING_FAILED", "인스턴스 폴더 밖으로 이어지는 경로는 지우지 않습니다.", { path: target });
  }
  if (isLink(target)) fs.rmSync(target);
}

/** 폴더 아래의 링크를 모두 걷어 낸다. JVM이 그 이름으로 쓰면 인스턴스 밖의 파일이 바뀐다. */
export function removeLinksIn(instanceDir: string, directory: string): void {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) removeLinksIn(instanceDir, target);
    else removeLink(instanceDir, target);
  }
}

export function forceRealDirectory(instanceDir: string, ...segments: string[]): string {
  rejectLinkAt(instanceDir, "인스턴스 폴더가 링크여서 배포하지 않습니다.");
  fs.mkdirSync(instanceDir, { recursive: true });
  let current = instanceDir;
  for (const segment of segments) {
    current = path.join(current, segment);
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isDirectory() === false) fs.rmSync(current);
    fs.mkdirSync(current, { recursive: true });
  }
  return current;
}
