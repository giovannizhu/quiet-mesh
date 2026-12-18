import { webcrypto } from "node:crypto";
import { handleNetworkPeers } from "@server/pages/multi-handlers";
import { openRegistry } from "@server/pages/network-registry";
import {
  createAdminSessionCookie,
  createNetworkSessionCookie,
} from "@server/pages/session";
import type { PagesEnv } from "@server/pages/types";
import { fakeBackend } from "./fake-backend";
import { seedActiveNetwork } from "./registry-fixtures";
import { SqliteD1 } from "./sqlite-d1";

const networkA = "aaaaaaaaaaaaaaaa";
const networkB = "bbbbbbbbbbbbbbbb";
const now = Date.now();

function env(database: SqliteD1): PagesEnv {
  return {
    SESSION_SECRET: "peers-bff-session-secret",
    NETWORK_CONFIG_KEY_V1: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    UPSTREAM_HOST_SUFFIXES: "example.test",
    NETWORKS_DB: database as unknown as D1Database,
    APP_ENV: "preview",
  };
}

async function ownerCookie(database: SqliteD1, networkId: string): Promise<string> {
  const record = (await openRegistry(env(database)).byId(networkId))!;
  return (await createNetworkSessionCookie(env(database), networkId, record.passwordVersion, now)).split(";", 1)[0]!;
}

async function adminCookie(database: SqliteD1): Promise<string> {
  return (await createAdminSessionCookie(env(database), now)).split(";", 1)[0]!;
}

const peersBody = {
  networkId: networkA,
  observedAtMs: now,
  peerTelemetry: { status: "ok" },
  peers: [
    { nodeId: "aaaaaaaaaa", name: "laptop", pathType: "direct", latency: 12, version: "1.14.2", online: true },
  ],
  roots: [
    { nodeId: "1111111111", role: "planet", endpoints: ["203.0.113.1/9993"], latency: 80, version: "1.14.2", reachable: true },
  ],
};

/** Network A's backend, serving the peers body when asked. */
function stubBackend(capabilities?: string[]) {
  return fakeBackend({ networkId: networkA, capabilities, routes: { "GET /v1/peers": () => peersBody } });
}

const paths = (backend: ReturnType<typeof fakeBackend>) => backend.calls.map((call) => call.path);

function get(networkId: string, cookie?: string, suffix = ""): Request {
  return new Request(`https://console.test/api/network/${networkId}/peers${suffix}`, {
    headers: cookie ? { Cookie: cookie } : {},
  });
}

let database: SqliteD1;

beforeEach(async () => {
  vi.stubGlobal("crypto", webcrypto);
  database = new SqliteD1();
  await seedActiveNetwork(env(database), networkA, { at: now });
  await seedActiveNetwork(env(database), networkB, { at: now });
});

afterEach(() => {
  database.close();
  vi.unstubAllGlobals();
});

describe("owner peers route", () => {
  it("proxies the owner's read to the backend's peers endpoint", async () => {
    const backend = stubBackend(["audit", "peers"]);
    const response = await handleNetworkPeers(get(networkA, await ownerCookie(database, networkA)), env(database), networkA);

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual(peersBody);
    expect(paths(backend)).toEqual(["/v1/network", "/v1/peers"]);
    const [, init] = backend.fetchMock.mock.calls[1]!;
    expect(init?.method).toBe("GET");
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer bearer-${networkA}`);
    expect(new Headers(init?.headers).get("X-ZT-Network-ID")).toBe(networkA);
  });

  it("rejects an Admin session, another Network's owner and no session without reaching the backend", async () => {
    const backend = stubBackend(["peers"]);
    const cookies = [await adminCookie(database), await ownerCookie(database, networkB), undefined];
    for (const cookie of cookies) {
      const response = await handleNetworkPeers(get(networkA, cookie), env(database), networkA);
      expect(response.status).toBe(401);
      expect(await response.text()).toContain("network_session_expired");
    }
    expect(backend.fetchMock).not.toHaveBeenCalled();
  });

  it("accepts only GET", async () => {
    const backend = stubBackend(["peers"]);
    for (const method of ["POST", "PUT", "DELETE"]) {
      const response = await handleNetworkPeers(
        new Request(`https://console.test/api/network/${networkA}/peers`, {
          method,
          headers: { Cookie: await ownerCookie(database, networkA), Origin: "https://console.test" },
        }),
        env(database),
        networkA,
      );
      expect(response.status).toBe(405);
    }
    expect(backend.fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a query string before reaching the backend", async () => {
    const backend = stubBackend(["peers"]);
    const response = await handleNetworkPeers(
      get(networkA, await ownerCookie(database, networkA), "?all=1"),
      env(database),
      networkA,
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("invalid_query");
    expect(backend.fetchMock).not.toHaveBeenCalled();
  });

  it("degrades to capability_unavailable when the backend does not declare peers", async () => {
    for (const capabilities of [undefined, [], ["audit", "memberTelemetry"]]) {
      const backend = stubBackend(capabilities);
      const response = await handleNetworkPeers(get(networkA, await ownerCookie(database, networkA)), env(database), networkA);
      expect(response.status).toBe(404);
      expect(await response.text()).toContain("capability_unavailable");
      expect(paths(backend)).toEqual(["/v1/network"]);
    }
  });
});
