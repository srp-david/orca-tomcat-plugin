import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { InstancePorts } from "../plugin/src/contract.ts";
import type { VerifiedResource } from "./db-guard.ts";
import { errorMessage, OtrError } from "./errors.ts";
import { forceRealDirectory, removeLink, removeLinksIn } from "./managed-path.ts";
import type { InstancePaths } from "./state.ts";
import { escapeXmlAttribute } from "./xml.ts";

// tomcatHome의 context.xml과 server.xml은 검사하지 않은 Resource를 담을 수 있어 복사하지 않고 새로 쓴다.
const COPIED_CONF = ["catalina.properties", "catalina.policy", "logging.properties", "web.xml"];

export function newShutdownToken(): string {
  return randomBytes(32).toString("hex");
}

export function renderServerXml(ports: InstancePorts, shutdownToken: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Server port="${ports.shutdown}" address="127.0.0.1" shutdown="${shutdownToken}">
  <Listener className="org.apache.catalina.startup.VersionLoggerListener"/>
  <Listener className="org.apache.catalina.core.JasperListener"/>
  <Listener className="org.apache.catalina.core.JreMemoryLeakPreventionListener"/>
  <Listener className="org.apache.catalina.core.ThreadLocalLeakPreventionListener"/>
  <Service name="Catalina">
    <Connector port="${ports.http}" address="127.0.0.1" protocol="org.apache.coyote.http11.Http11Protocol" connectionTimeout="20000"/>
    <Engine name="Catalina" defaultHost="localhost">
      <Host name="localhost" appBase="webapps" unpackWARs="false" autoDeploy="false"/>
    </Engine>
  </Service>
</Server>
`;
}

export function renderContextXml(
  paths: InstancePaths,
  sessionCookieName: string,
  resources: VerifiedResource[],
): string {
  const sessions = path.join(paths.dir, "sessions", "SESSIONS.ser");
  return `<?xml version="1.0" encoding="UTF-8"?>
<Context docBase="${escapeXmlAttribute(paths.app)}" reloadable="false" allowLinking="false" sessionCookieName="${sessionCookieName}">
  <Manager pathname="${escapeXmlAttribute(sessions)}"/>
  ${resources.map((resource) => resource.xml).join("\n  ")}
</Context>
`;
}

export interface CatalinaBase {
  paths: InstancePaths;
  tomcatHome: string;
  ports: InstancePorts;
  shutdownToken: string;
  sessionCookieName: string;
  resources: VerifiedResource[];
}

export function writeCatalinaBase(base: CatalinaBase): void {
  const { paths, tomcatHome } = base;
  try {
    fs.rmSync(paths.conf, { recursive: true, force: true });
    const descriptors = forceRealDirectory(paths.dir, "conf", "Catalina", "localhost");
    for (const directory of ["log", "logs", "temp", "work", "webapps", "sessions"]) {
      removeLinksIn(paths.dir, forceRealDirectory(paths.dir, directory));
    }
    for (const name of COPIED_CONF) fs.copyFileSync(path.join(tomcatHome, "conf", name), path.join(paths.conf, name));
    fs.writeFileSync(path.join(paths.conf, "context.xml"), "<Context/>\n");
    fs.writeFileSync(path.join(paths.conf, "server.xml"), renderServerXml(base.ports, base.shutdownToken), { mode: 0o600 });
    fs.writeFileSync(
      path.join(descriptors, "hypertexERP.xml"),
      renderContextXml(paths, base.sessionCookieName, base.resources),
      { mode: 0o600 },
    );
    removeLink(paths.dir, paths.secretFile);
    fs.writeFileSync(paths.secretFile, base.shutdownToken, { mode: 0o600 });
  } catch (error) {
    if (error instanceof OtrError) throw error;
    throw new OtrError("RENDER_FAILED", `Tomcat 설정을 만들지 못했습니다: ${errorMessage(error)}`);
  }
}
