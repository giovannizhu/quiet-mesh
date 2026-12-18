import { webcrypto } from "node:crypto";
import { handleNetworkConfig } from "@server/pages/multi-handlers";
import { openRegistry } from "@server/pages/network-registry";
import {
  createAdminSessionCookie,
  createNetworkSessionCookie,
} from "@server/pages/session";
import type { PagesEnv } from "@server/pages/types";
import { fakeBackend, scopedJson, scopeHeaders } from "./fake-backend";
import { seedActiveNetwork } from "./registry-fixtures";
import { SqliteD1 } from "./sqlite-d1";

const networkA = "aaaaaaaaaaaaaaaa";
const networkB = "bbbbbbbbbbbbbbbb";
const now = Date.now();

function env(database: SqliteD1): PagesEnv {
  return {
    SESSION_SECRET: "network-config-bff-session-secret",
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

const configBody = {
  networkId: networkA,
  revision: "a".repeat(64),
  config: {
    name: "example-lab",
    private: true,
    enableBroadcast: true,
    mtu: 2800,
    multicastLimit: 32,
    v4AssignMode: { zt: true },
    v6AssignMode: { zt: false, "6plane": false, rfc4193: false },
    routes: [{ target: "192.0.2.0/24", via: null }],
    ipAssignmentPools: [{ ipRangeStart: "192.0.2.1", ipRangeEnd: "192.0.2.254" }],
    dns: null,
    rules: [{ type: "ACTION_ACCEPT" }],
    capabilities: [],
    tags: [],
  },
};

/** Network A's backend, serving the config snapshot when asked. */
function stubBackend(capabilities?: string[]) {
  return fakeBackend({ networkId: networkA, capabilities, routes: { "GET /v1/network/config": () => configBody } });
}

const paths = (backend: ReturnType<typeof fakeBackend>) => backend.calls.map((call) => call.path);

function get(networkId: string, cookie?: string, suffix = ""): Request {
  return new Request(`https://console.test/api/network/${networkId}/config${suffix}`, {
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

describe("owner network config route", () => {
  it("proxies the owner's read to the backend's network config endpoint", async () => {
    const backend = stubBackend(["audit", "networkConfig"]);
    const response = await handleNetworkConfig(get(networkA, await ownerCookie(database, networkA)), env(database), networkA);

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual(configBody);
    expect(paths(backend)).toEqual(["/v1/network", "/v1/network/config"]);
    const [, init] = backend.fetchMock.mock.calls[1]!;
    expect(init?.method).toBe("GET");
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer bearer-${networkA}`);
    expect(new Headers(init?.headers).get("X-ZT-Network-ID")).toBe(networkA);
  });

  it("rejects an Admin session, another Network's owner and no session without reaching the backend", async () => {
    const backend = stubBackend(["networkConfig"]);
    const cookies = [await adminCookie(database), await ownerCookie(database, networkB), undefined];
    for (const cookie of cookies) {
      const response = await handleNetworkConfig(get(networkA, cookie), env(database), networkA);
      expect(response.status).toBe(401);
      expect(await response.text()).toContain("network_session_expired");
    }
    expect(backend.fetchMock).not.toHaveBeenCalled();
  });

  it("accepts only GET and PATCH", async () => {
    const backend = stubBackend(["networkConfig"]);
    for (const method of ["POST", "PUT", "DELETE"]) {
      const response = await handleNetworkConfig(
        new Request(`https://console.test/api/network/${networkA}/config`, {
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
    const backend = stubBackend(["networkConfig"]);
    const response = await handleNetworkConfig(
      get(networkA, await ownerCookie(database, networkA), "?full=1"),
      env(database),
      networkA,
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("invalid_query");
    expect(backend.fetchMock).not.toHaveBeenCalled();
  });

  it("degrades to capability_unavailable when the backend does not declare networkConfig", async () => {
    for (const capabilities of [undefined, [], ["audit"]]) {
      const backend = stubBackend(capabilities);
      const response = await handleNetworkConfig(get(networkA, await ownerCookie(database, networkA)), env(database), networkA);
      expect(response.status).toBe(404);
      expect(await response.text()).toContain("capability_unavailable");
      expect(paths(backend)).toEqual(["/v1/network"]);
    }
  });

  it("refuses a backend answering for a different Network", async () => {
    fakeBackend({
      networkId: networkA,
      capabilities: ["networkConfig"],
      fallback: () => scopedJson(networkB, configBody),
    });
    const response = await handleNetworkConfig(get(networkA, await ownerCookie(database, networkA)), env(database), networkA);
    expect(response.status).toBe(502);
    expect(await response.text()).toContain("network_identity_mismatch");
  });
});

const savedBody = { ...configBody, revision: "b".repeat(64), changedFields: ["name"] };

/** Network A's backend for writes: `respond` answers PATCH /v1/network/config, scoped to the Network. */
function stubWriteBackend(respond: () => Response) {
  return fakeBackend({
    networkId: networkA,
    capabilities: ["networkConfig"],
    fallback: () => {
      const response = respond();
      return new Response(response.body, {
        status: response.status,
        headers: { ...scopeHeaders(networkA), "Content-Type": "application/json" },
      });
    },
  });
}

function patch(networkId: string, body: unknown, options: { cookie?: string; origin?: string | null } = {}): Request {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (options.cookie) headers.Cookie = options.cookie;
  if (options.origin !== null) headers.Origin = options.origin ?? "https://console.test";
  return new Request(`https://console.test/api/network/${networkId}/config`, {
    method: "PATCH",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const edit = {
  expectedRevision: "a".repeat(64),
  name: "renamed-lab",
  routes: [{ target: "192.0.2.0/24", via: null }],
};

describe("owner network config edit", () => {
  it("forwards the owner's whitelisted edit to the backend and returns the new snapshot", async () => {
    const backend = stubWriteBackend(() => Response.json(savedBody));
    const response = await handleNetworkConfig(
      patch(networkA, edit, { cookie: await ownerCookie(database, networkA) }),
      env(database),
      networkA,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(savedBody);
    expect(backend.calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "GET /v1/network",
      "PATCH /v1/network/config",
    ]);
    expect(backend.calls[1]!.body).toEqual(edit);
    const [, init] = backend.fetchMock.mock.calls[1]!;
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer bearer-${networkA}`);
    expect(new Headers(init?.headers).get("X-ZT-Network-ID")).toBe(networkA);
  });

  it("requires a same-origin request", async () => {
    const backend = stubWriteBackend(() => Response.json(savedBody));
    const cookie = await ownerCookie(database, networkA);
    for (const origin of [null, "https://evil.example", "null"]) {
      const response = await handleNetworkConfig(patch(networkA, edit, { cookie, origin }), env(database), networkA);
      expect(response.status).toBe(403);
      expect(await response.text()).toContain("csrf_rejected");
    }
    expect(backend.fetchMock).not.toHaveBeenCalled();
  });

  it("accepts only the owner's session", async () => {
    const backend = stubWriteBackend(() => Response.json(savedBody));
    for (const cookie of [await adminCookie(database), await ownerCookie(database, networkB), undefined]) {
      const response = await handleNetworkConfig(patch(networkA, edit, { cookie }), env(database), networkA);
      expect(response.status).toBe(401);
    }
    expect(backend.fetchMock).not.toHaveBeenCalled();
  });

  it("forwards only editable keys: read-only, unknown and malformed bodies never reach the backend", async () => {
    const backend = stubWriteBackend(() => Response.json(savedBody));
    const cookie = await ownerCookie(database, networkA);
    const cases: [unknown, number, string][] = [
      [{ ...edit, rules: [] }, 400, "invalid_field"],
      [{ ...edit, private: false }, 400, "invalid_field"],
      [{ ...edit, authTokens: [] }, 400, "invalid_field"],
      [JSON.stringify({ ...edit, name: "x".repeat(9_000) }), 413, "body_too_large"],
      ["not json", 400, "invalid_json"],
    ];
    for (const [body, status, code] of cases) {
      const response = await handleNetworkConfig(patch(networkA, body, { cookie }), env(database), networkA);
      expect(response.status).toBe(status);
      expect((await response.json() as { error: { code: string } }).error.code).toBe(code);
    }
    expect(backend.fetchMock).not.toHaveBeenCalled();
  });

  it("leaves value rules (revision, empty patch) to the backend and passes its answer through", async () => {
    const backend = stubWriteBackend(() => Response.json(
      { error: { code: "invalid_expected_revision", message: "expectedRevision must be the revision last read" }, requestId: "r" },
      { status: 400 },
    ));
    const response = await handleNetworkConfig(
      patch(networkA, { expectedRevision: 7, name: "x" }, { cookie: await ownerCookie(database, networkA) }),
      env(database),
      networkA,
    );
    expect(response.status).toBe(400);
    expect((await response.json() as { error: { code: string } }).error.code).toBe("invalid_expected_revision");
    expect(backend.calls.find((call) => call.method === "PATCH")?.body).toEqual({ expectedRevision: 7, name: "x" });
  });

  it("passes a revision conflict through", async () => {
    stubWriteBackend(() => Response.json(
      { error: { code: "revision_conflict", message: "network config changed since it was read" }, requestId: "r" },
      { status: 409 },
    ));
    const response = await handleNetworkConfig(
      patch(networkA, edit, { cookie: await ownerCookie(database, networkA) }),
      env(database),
      networkA,
    );
    expect(response.status).toBe(409);
    expect((await response.json() as { error: { code: string } }).error.code).toBe("revision_conflict");
  });

  it("passes the located field and the affected members of a rejected edit through, and nothing else", async () => {
    stubWriteBackend(() => Response.json({
      error: {
        code: "members_outside_routes",
        message: "authorized members would have addresses outside every route",
        field: "routes",
        members: [{ nodeId: "aaaaaaaaaa", ips: ["198.51.100.5"], name: "dropped" }],
        secret: "dropped",
      },
      requestId: "r",
    }, { status: 422 }));
    const response = await handleNetworkConfig(
      patch(networkA, edit, { cookie: await ownerCookie(database, networkA) }),
      env(database),
      networkA,
    );
    expect(response.status).toBe(422);
    const body = await response.json() as { error: Record<string, unknown> };
    expect(body.error).toEqual({
      code: "members_outside_routes",
      message: "authorized members would have addresses outside every route",
      field: "routes",
      members: [{ nodeId: "aaaaaaaaaa", ips: ["198.51.100.5"] }],
    });
  });

  it("passes the index of an invalid list entry through", async () => {
    stubWriteBackend(() => Response.json({
      error: { code: "pool_outside_routes", message: "m", field: "ipAssignmentPools", index: 1 },
      requestId: "r",
    }, { status: 422 }));
    const response = await handleNetworkConfig(
      patch(networkA, edit, { cookie: await ownerCookie(database, networkA) }),
      env(database),
      networkA,
    );
    const body = await response.json() as { error: Record<string, unknown> };
    expect(body.error).toMatchObject({ code: "pool_outside_routes", field: "ipAssignmentPools", index: 1 });
  });

  it("does not write when the backend does not declare networkConfig", async () => {
    const backend = stubBackend(["audit"]);
    const response = await handleNetworkConfig(
      patch(networkA, edit, { cookie: await ownerCookie(database, networkA) }),
      env(database),
      networkA,
    );
    expect(response.status).toBe(404);
    expect(paths(backend)).toEqual(["/v1/network"]);
  });
});
