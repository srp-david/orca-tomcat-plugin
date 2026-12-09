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

const samePath = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

function unsafe(message: string, target: string): OtrError {
  return new OtrError("UNSAFE_PATH", message, { path: target });
}

/**
 * 지울 대상이 OTR_HOME/instances 바로 아래의 그 인스턴스 폴더인지 확인하고 그 경로를 돌려준다.
 * 홈·instances·인스턴스 폴더가 링크(정션 포함)거나 실제 경로가 그 자리를 벗어나거나, state.json이 기록한 폴더와 다르면 거절한다.
 */
export function verifiedInstanceDir(home: string, id: string, recordedDir: string | null): string {
  const instances = path.join(home, "instances");
  const dir = path.join(instances, id);
  for (const target of [home, instances, dir]) {
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat === undefined) throw new OtrError("INSTANCE_NOT_FOUND", "인스턴스 폴더가 없습니다.", { path: target });
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw unsafe("OTR_HOME, instances, 인스턴스 폴더 가운데 링크이거나 폴더가 아닌 것이 있어 지우지 않았습니다.", target);
    }
  }
  const realInstances = fs.realpathSync.native(instances);
  const realDir = fs.realpathSync.native(dir);
  if (!samePath(realInstances, path.join(fs.realpathSync.native(home), "instances")) || !samePath(realDir, path.join(realInstances, id))) {
    throw unsafe("인스턴스 폴더의 실제 경로가 OTR_HOME/instances 밖이라 지우지 않았습니다.", dir);
  }
  if (recordedDir !== null && !samePath(recordedDir, dir)) {
    throw unsafe("state.json에 기록된 인스턴스 폴더가 이 OTR_HOME의 폴더와 달라 지우지 않았습니다.", dir);
  }
  return dir;
}

/** 링크(정션 포함)는 따라 들어가지 않고 링크 자체만 지운다. Windows는 폴더 링크를 rmdir로만 지울 수 있다. */
function removeLinkOnly(target: string): void {
  try {
    fs.unlinkSync(target);
  } catch (error) {
    if (!["EPERM", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    fs.rmdirSync(target);
  }
}

function removeFile(target: string): void {
  try {
    fs.unlinkSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    // 읽기 전용 속성이면 지울 수 없어 쓰기를 허용한 뒤 다시 지운다.
    fs.chmodSync(target, 0o666);
    fs.unlinkSync(target);
  }
}

/** 폴더 아래를 링크를 따라가지 않고 모두 지운다. 링크가 가리키는 밖의 파일은 그대로 남는다. */
export function removeTreeWithoutFollowing(target: string): void {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (stat === undefined) return;
  if (stat.isSymbolicLink()) return removeLinkOnly(target);
  if (!stat.isDirectory()) return removeFile(target);
  for (const name of fs.readdirSync(target)) removeTreeWithoutFollowing(path.join(target, name));
  fs.rmdirSync(target);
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
