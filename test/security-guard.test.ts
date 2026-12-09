import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { inspect } from "node:util";

const root = path.resolve(import.meta.dirname, "..");
// .local·.scratch·.vstack은 커밋하지 않는 작업 폴더(.git/info/exclude)라 공개 저장소에 올라가지 않는다.
const SKIPPED = new Set([".git", "node_modules", ".orca", "coverage", "dist", ".local", ".scratch", ".vstack"]);

function files(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (SKIPPED.has(entry.name)) return [];
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? files(file) : [file];
  });
}

const all = files(root).map((file) => ({
  name: path.relative(root, file).replaceAll("\\", "/"),
  text: fs.readFileSync(file, "utf8"),
}));
const shipped = all.filter(({ name }) => /^(src|bin|plugin)\//.test(name));
const executable = all.filter(({ name }) => /^(src|bin|plugin|test\/e2e)\//.test(name));

function violations(sources: typeof all, pattern: RegExp): string[] {
  return sources.flatMap(({ name, text }) => (text.match(pattern) ?? []).map((hit) => `${name}: ${hit}`));
}

test("검사 대상 파일을 실제로 찾는다", () => {
  assert.ok(shipped.some(({ name }) => name === "src/process.ts"));
  assert.ok(shipped.some(({ name }) => name === "plugin/src/contract.ts"));
  assert.ok(shipped.some(({ name }) => name === "bin/orca-tomcat-runner.mjs"));
});

test("셸을 거쳐 프로세스를 띄우지 않는다", () => {
  assert.deepEqual(violations(executable, /shell\s*:\s*(?!false\b)\w+/g), []);
  assert.deepEqual(violations(executable, /\b(?:execSync|spawnSync|fork)\b|\bexec\s*\(\s*["'`]/g), []);
  assert.deepEqual(violations(executable, /cmd(?:\.exe)?\s*["'`]?\s*,?\s*\[?\s*["'`]?\/c/gi), []);
  for (const { name, text } of executable) {
    for (const [, names] of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*"node:child_process"/g)) {
      const imported = names!.split(",").map((part) => part.replace("type ", "").trim()).filter(Boolean);
      for (const entry of imported) assert.ok(["spawn", "execFile", "ChildProcess"].includes(entry), `${name}: ${entry}`);
    }
  }
});

test("taskkill을 쓰지 않고 강제 종료는 stopProcess 한 곳에만 있다", () => {
  assert.deepEqual(violations(shipped, /taskkill|Stop-Process/gi), []);
  assert.deepEqual(violations(shipped, /process\.kill\([^)]*SIG[^)]*\)/g), ['src/process.ts: process.kill(pid, "SIGKILL")']);
});

test("하드링크·정션 배포와 allowLinking을 쓰지 않는다", () => {
  assert.deepEqual(violations(shipped, /\b(?:linkSync|symlinkSync|symlink|link)\s*\(|COPYFILE_FICLONE/g), []);
  assert.deepEqual(violations(shipped, /allowLinking="(?!false")/g), []);
});

test("운영 DB 허용 옵션과 플랫폼 밖 의존성이 없다", () => {
  assert.deepEqual(violations(shipped, /allow-prod-db|allowProdDb/gi), []);
  for (const { name, text } of shipped) {
    for (const [, specifier] of text.matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)) {
      const allowed = name.startsWith("plugin/") ? /^(?:node:|\.{1,2}\/|orca(?:\/|$))/ : /^(node:|\.{1,2}\/)/;
      assert.match(specifier!, allowed, name);
    }
  }
});

function realCredentials(text: string): string[] {
  const pattern = /\b(?:password|passwd|username)["']?\s*[=:]\s*\\?(["'])((?:(?!\1)[^\\\r\n])+)\\?\1/gi;
  return [...text.matchAll(pattern)].map((match) => match[2]!).filter((value) => !/^(?:fake|\$\{|\*)/.test(value));
}

test("자격 증명 지킴이는 따옴표 표기마다 실제 값을 잡고 가짜 값은 통과시킨다", () => {
  for (const quote of ['"', "'", '\\"', "\\'"]) {
    for (const key of ["password", "PASSWORD", "passwd", "username"]) {
      for (const assign of ["=", " = ", ": "]) {
        const attribute = (value: string) => `<Resource ${key}${assign}${quote}${value}${quote} maxActive="20"/>`;
        assert.deepEqual(realCredentials(attribute("S3cret-value")), ["S3cret-value"], attribute("S3cret-value"));
        assert.deepEqual(realCredentials(attribute("fake-password")), []);
        assert.deepEqual(realCredentials(attribute("${PASSWORD}")), []);
      }
    }
  }
  assert.deepEqual(realCredentials(JSON.stringify({ password: ["S3cret", "value"].join("-") })), ["S3cret-value"]);
});

function realAddresses(text: string): string[] {
  const documentation = /^(?:127\.0\.0\.1|0\.0\.0\.0|192\.0\.2\.\d+|198\.51\.100\.\d+|203\.0\.113\.\d+)$/;
  return (text.match(/(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?![\w.])/g) ?? []).filter((hit) => !documentation.test(hit));
}

function realOracleHosts(text: string): string[] {
  return [...text.matchAll(/jdbc:oracle:thin:@([A-Za-z0-9.-]+):\d+/gi)]
    .map((match) => match[1]!)
    .filter((host) => !/^(?:192\.0\.2\.|198\.51\.100\.|db\.example)/.test(host));
}

/** 찾은 값은 assert에 넘기지 않는다. 실패 출력에 그대로 남기 때문이다. */
function assertClean(name: string, text: string): void {
  const findings = {
    "가짜가 아닌 자격 증명": realCredentials(text).length,
    "문서용 대역 밖의 IPv4": realAddresses(text).length,
    "가짜가 아닌 Oracle 호스트": realOracleHosts(text).length,
  };
  for (const [kind, count] of Object.entries(findings)) assert.equal(count, 0, `${name}: ${kind} ${count}건 발견`);
}

test("자격 증명·실제 주소·Oracle 호스트가 저장소에 없다", () => {
  for (const { name, text } of all) assertClean(name, text);
});

test("지킴이가 실패해도 찾은 값을 출력하지 않는다", () => {
  const marker = "SyntheticMarker";
  const address = [10, 20, 30, 40].join(".");
  for (const [leak, text] of [
    [marker, `password=${JSON.stringify(marker)}`],
    [marker, `<Resource username='${marker}'/>`],
    [address, `host ${address}`],
    [marker, ["jdbc:oracle:thin:", `${marker}:1521:x`].join("@")],
  ] as const) {
    assert.throws(
      () => assertClean("sample.xml", text),
      (error: unknown) => {
        assert.ok(error instanceof assert.AssertionError);
        const report = [error.message, error.stack, inspect(error, { depth: null })].join("\n");
        assert.equal(report.includes(leak), false, "실패 출력에 찾은 값이 있다");
        assert.match(error.message, /sample\.xml.*1건/);
        return true;
      },
    );
  }
  assert.doesNotThrow(() => assertClean("sample.xml", `password="fake-password" 192.0.2.1`));
});
