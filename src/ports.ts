import net from "node:net";
import path from "node:path";
import type { ErpType, InstancePorts, InstanceState } from "../plugin/src/contract.ts";
import { OtrError } from "./errors.ts";
import { assertManagedRoots } from "./managed-path.ts";
import { instancePaths, isLockHeld, isProcessAlive, listStates, withLock } from "./state.ts";

const RANGES = {
  http: [18080, 18179],
  shutdown: [18500, 18599],
  jdwp: [15005, 15104],
} as const;
type Purpose = keyof typeof RANGES;

/** 같은 /hypertexERP/ 경로를 쓰는 프로젝트끼리 브라우저 캐시·sessionStorage가 섞이지 않도록 프로젝트별 HTTP 대역을 나눈다. */
export const HTTP_PORT_BANDS: Readonly<Record<ErpType, readonly [number, number]>> = {
  "erp-gg": [18080, 18109],
  "erp-ggfac": [18110, 18139],
  "erp-dcode": [18140, 18169],
};

export function httpPortRange(erpType?: ErpType): readonly [number, number] {
  return erpType === undefined ? RANGES.http : HTTP_PORT_BANDS[erpType];
}

const CONNECT_TIMEOUT_MS = 3_000;
const REGISTRY_WAIT_MS = 10_000;

function canBind(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => server.close(() => resolve(true)));
  });
}

function refusesConnection(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" });
    const finish = (refused: boolean) => {
      socket.destroy();
      resolve(refused);
    };
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => finish(false));
    socket.once("connect", () => finish(false));
    socket.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ECONNREFUSED"));
  });
}

/** Windows에서는 0.0.0.0이나 ::에 점유된 포트도 127.0.0.1 bind에 성공하므로 connect까지 확인한다. */
export async function isPortFree(port: number): Promise<boolean> {
  return (await canBind(port)) && (await refusesConnection(port));
}

function holdsPorts(home: string, state: InstanceState): boolean {
  return state.pid === null ? isLockHeld(instancePaths(home, state.id).lockFile) : isProcessAlive(state.pid);
}

export interface PortRequest {
  home: string;
  id: string;
  erpType?: ErpType;
  previous: InstancePorts | null;
  http: number | "auto";
  jdwp: number | "auto" | "off";
}

/** registry.lock을 쥔 채 reserve를 부른다. reserve가 state.json에 남긴 포트를 다음 할당이 피한다. */
export async function allocatePorts<T>(request: PortRequest, reserve: (ports: InstancePorts) => T): Promise<T> {
  assertManagedRoots(request.home, request.id);
  return withLock(
    path.join(request.home, "registry.lock"),
    async () => {
      const reserved = new Set<number>();
      for (const state of listStates(request.home).states) {
        if (state.id === request.id || !holdsPorts(request.home, state)) continue;
        for (const port of [state.ports.http, state.ports.shutdown, state.ports.jdwp]) {
          if (port !== null) reserved.add(port);
        }
      }
      const available = async (port: number) => !reserved.has(port) && (await isPortFree(port));

      async function choose(purpose: Purpose, requested: number | "auto", previous: number | null): Promise<number> {
        const port = await pick(purpose, requested, previous);
        reserved.add(port);
        return port;
      }
      async function pick(purpose: Purpose, requested: number | "auto", previous: number | null): Promise<number> {
        if (requested !== "auto") {
          if (await available(requested)) return requested;
          throw new OtrError("PORT_CONFLICT", `포트 ${requested}을(를) 이미 다른 프로세스나 인스턴스가 쓰고 있습니다.`, {
            purpose,
            port: requested,
          });
        }
        const [first, last] = purpose === "http" ? httpPortRange(request.erpType) : RANGES[purpose];
        // 구버전 state.json에 다른 대역 HTTP 포트가 남아 있으면 자기 프로젝트 대역으로 자동 이관한다.
        const canReuse = purpose !== "http" || (previous !== null && first <= previous && previous <= last);
        if (previous !== null && canReuse && (await available(previous))) return previous;
        for (let port = first; port <= last; port++) {
          if (await available(port)) return port;
        }
        throw new OtrError("PORT_CONFLICT", `${first}~${last} 대역에 빈 포트가 없습니다.`, { purpose });
      }

      const { previous } = request;
      const ports: InstancePorts = {
        http: await choose("http", request.http, previous?.http ?? null),
        shutdown: await choose("shutdown", "auto", previous?.shutdown ?? null),
        jdwp: request.jdwp === "off" ? null : await choose("jdwp", request.jdwp, previous?.jdwp ?? null),
      };
      return reserve(ports);
    },
    { busyCode: "REGISTRY_BUSY", waitMs: REGISTRY_WAIT_MS },
  );
}
