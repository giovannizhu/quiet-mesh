import { webcrypto } from "node:crypto";
import { handleAdminNetwork } from "@server/pages/multi-handlers";
import { NOTIFICATION_PURGE_TIMEOUT_MS } from "@server/pages/network-upstream";
import { createPasswordVerifier } from "@server/pages/password";
import { openRegistry } from "@server/pages/network-registry";
import { createAdminSessionCookie } from "@server/pages/session";
import type { NetworkConfig, PagesEnv } from "@server/pages/types";
import { fakeBackend, type BackendRoute } from "./fake-backend";
import { seedActiveNetwork } from "./registry-fixtures";
import { SqliteD1 } from "./sqlite-d1";

// Deleting a Network from the Registry then asks its backend, best effort, to purge the
// Network's Notification channels, so a deleted Network stops sending alerts. A delete that
// loses a revision race purges nothing. Disabling a Network leaves notifications alone.

const networkA = "aaaaaaaaaaaaaaaa";
const upstreamOrigin = "https://zt-api.example.test";
const ADMIN_PASSWORD = "admin-password-example";
const ORIGIN = "https://console.test";
const now = Date.now();
let adminPasswordHash: string;

beforeAll(async () => {
  vi.stubGlobal("crypto", webcrypto);
  adminPasswordHash = await createPasswordVerifier(ADMIN_PASSWORD);
});

let database: SqliteD1;

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  database = new SqliteD1();
});

afterEach(() => {
  database.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function env(extra: Partial<PagesEnv> = {}): PagesEnv {
  return {
    SESSION_SECRET: "registry-delete-session-secret",
    NETWORK_CONFIG_KEY_V1: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    UPSTREAM_HOST_SUFFIXES: "example.test",
    ADMIN_PASSWORD_HASH: adminPasswordHash,
    NETWORKS_DB: database as unknown as D1Database,
    APP_ENV: "preview",
    ...extra,
  };
}

async function registerPending(networkId: string): Promise<void> {
  await openRegistry(env(), { now: () => now }).create({ networkId, publicRef: "R".repeat(22), privateLabel: "" });
}

/** A claimed Network whose saved upstream config points at the example backend. */
async function registerClaimed(networkId: string, config: NetworkConfig = { upstreamOrigin, bffBearer: "bearer-example-a" }): Promise<void> {
  await seedActiveNetwork(env(), networkId, { at: now, config });
}

interface BackendBehaviour {
  capabilities?: string[];
  purge?: BackendRoute;
}

/** Network A's backend; each call notes whether the Network was still registered at that moment. */
function stubBackend(behaviour: BackendBehaviour = {}) {
  const registered: boolean[] = [];
  const backend = fakeBackend({
    networkId: networkA,
    capabilities: behaviour.capabilities ?? ["audit", "notifications"],
    onCall: async () => {
      registered.push((await openRegistry(env()).byId(networkA)) !== null);
    },
    routes: {
      "DELETE /v1/notifications/channels": behaviour.purge
        ?? (() => ({ purged: 2, channelIds: ["0123456789abcdef", "fedcba9876543210"], requestId: "upstream-req" })),
    },
  });
  return {
    ...backend,
    purge: () => {
      const index = backend.calls.findIndex((call) => call.method === "DELETE");
      return index < 0 ? undefined : { ...backend.calls[index]!, registered: registered[index] };
    },
  };
}

async function adminRequest(method: string, body?: unknown, path = `/api/admin/networks/${networkA}`): Promise<Request> {
  const cookie = (await createAdminSessionCookie(env(), now)).split(";", 1)[0]!;
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function deleteA(environment: PagesEnv = env(), password = ADMIN_PASSWORD): Promise<Response> {
  const record = (await openRegistry(environment).byId(networkA))!;
  return handleAdminNetwork(await adminRequest("DELETE", {
    networkId: networkA,
    confirmation: networkA,
    revision: record.revision,
    adminPassword: password,
  }), environment, networkA);
}

describe("Registry delete purges the Network's Notification channels", () => {
  it("deletes, then asks the backend to purge with the Network's saved upstream config", async () => {
    await registerClaimed(networkA);
    const backend = stubBackend();

    const response = await deleteA();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deleted: true, notificationPurge: "purged", purgedChannels: 2 });
    const purge = backend.purge();
    expect(purge).toMatchObject({
      url: `${upstreamOrigin}/v1/notifications/channels`,
      registered: false,
      body: { reason: "network_removed" },
    });
    expect(purge!.headers.get("Authorization")).toBe("Bearer bearer-example-a");
    expect(purge!.headers.get("X-ZT-Network-ID")).toBe(networkA);
    // The purged channels' channel.deleted events record the Admin as their actor.
    expect(purge!.headers.get("X-Actor")).toBe("admin");
    expect(await openRegistry(env()).byId(networkA)).toBeNull();
  });

  it("still deletes when the backend is unreachable, and warns that channels may remain", async () => {
    await registerClaimed(networkA);
    const fetchStub = vi.fn(async () => {
      throw new TypeError("connect ECONNREFUSED");
    });
    vi.stubGlobal("fetch", fetchStub);

    const response = await deleteA();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      deleted: true,
      notificationPurge: "failed",
      warning: "notification_channels_may_remain",
    });
    expect(fetchStub).toHaveBeenCalled();
    expect(await openRegistry(env()).byId(networkA)).toBeNull();
  });

  it("gives up on a backend that does not answer within the purge timeout", async () => {
    await registerClaimed(networkA);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const fetchStub = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }));
    vi.stubGlobal("fetch", fetchStub);

    const pending = deleteA();
    await vi.waitFor(() => expect(fetchStub).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(NOTIFICATION_PURGE_TIMEOUT_MS);
    const response = await pending;

    expect(await response.json()).toMatchObject({ deleted: true, notificationPurge: "failed" });
    expect(await openRegistry(env()).byId(networkA)).toBeNull();
  });

  it.each([
    ["a backend without the purge route (405)", () => Response.json(
      { error: { code: "method_not_allowed", message: "method not allowed" } },
      { status: 405, headers: { "X-ZT-Network-ID": networkA } },
    )],
    ["a backend answering for another Network", () => Response.json(
      { purged: 1, channelIds: ["0123456789abcdef"] },
      { headers: { "X-ZT-Network-ID": "bbbbbbbbbbbbbbbb" } },
    )],
    ["a redirect", () => new Response(null, { status: 302, headers: { Location: "https://elsewhere.example.test/" } })],
  ])("treats %s as a failed purge", async (_name, purge) => {
    await registerClaimed(networkA);
    stubBackend({ purge });

    const body = await (await deleteA()).json();

    expect(body).toEqual({ deleted: true, notificationPurge: "failed", warning: "notification_channels_may_remain" });
    expect(await openRegistry(env()).byId(networkA)).toBeNull();
  });

  it("does not call the purge route on a backend without the notifications capability", async () => {
    await registerClaimed(networkA);
    const backend = stubBackend({ capabilities: ["audit"] });

    const body = await (await deleteA()).json();

    expect(body).toEqual({ deleted: true, notificationPurge: "not_needed" });
    expect(backend.calls.map((call) => call.method)).toEqual(["GET"]);
  });

  it("does not contact any backend for a Network that was never claimed", async () => {
    await registerPending(networkA);
    const backend = stubBackend();

    const body = await (await deleteA()).json();

    expect(body).toEqual({ deleted: true, notificationPurge: "not_needed" });
    expect(backend.fetchMock).not.toHaveBeenCalled();
  });

  it("purges nothing when the delete is refused", async () => {
    await registerClaimed(networkA);
    const backend = stubBackend();

    const response = await deleteA(env(), "wrong-password-example");

    expect(response.status).toBe(403);
    expect(backend.fetchMock).not.toHaveBeenCalled();
    expect(await openRegistry(env()).byId(networkA)).not.toBeNull();
  });

  it("purges nothing when the Registry delete loses a revision race", async () => {
    await registerClaimed(networkA);
    const backend = stubBackend();
    const batch = database.batch.bind(database);
    vi.spyOn(database, "batch").mockImplementationOnce(async (statements) => {
      // Another Admin edits the Network between the handler's read and its delete.
      await database.prepare("UPDATE networks SET revision = revision + 1 WHERE network_id = ?").bind(networkA).run();
      return batch(statements);
    });

    const response = await deleteA();

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "revision_conflict" } });
    expect(backend.calls.filter((call) => call.method === "DELETE")).toEqual([]);
    expect(await openRegistry(env()).byId(networkA)).not.toBeNull();
  });

  it("leaves notifications alone when a Network is disabled and enabled again", async () => {
    await registerClaimed(networkA);
    const backend = stubBackend();

    for (const action of ["disable", "enable"] as const) {
      const record = (await openRegistry(env()).byId(networkA))!;
      const response = await handleAdminNetwork(
        await adminRequest("POST", { revision: record.revision }, `/api/admin/networks/${networkA}/${action}`),
        env(),
        networkA,
        action,
      );
      expect(response.status).toBe(200);
    }

    expect(backend.fetchMock).not.toHaveBeenCalled();
    expect((await openRegistry(env()).byId(networkA))!.status).toBe("active");
  });

  it("uses the local backend in the Docker deployment", async () => {
    const localBackend = { upstreamOrigin: "http://127.0.0.1:18090", bffBearer: "local-backend-bearer-example" };
    const docker = env({ LOCAL_BACKEND: localBackend });
    await registerPending(networkA);
    const backend = stubBackend();

    const body = await (await deleteA(docker)).json();

    expect(body).toEqual({ deleted: true, notificationPurge: "purged", purgedChannels: 2 });
    const purge = backend.purge()!;
    expect(purge.url).toBe("http://127.0.0.1:18090/v1/notifications/channels");
    expect(purge.headers.get("Authorization")).toBe("Bearer local-backend-bearer-example");
  });
});

describe("Registry delete separates a stale revision from a wrong password", () => {
  async function deleteWith(revision: number, password: string): Promise<Response> {
    return handleAdminNetwork(await adminRequest("DELETE", {
      networkId: networkA, confirmation: networkA, revision, adminPassword: password,
    }), env(), networkA);
  }

  it("answers 409 revision_conflict for a stale revision with the right password", async () => {
    await registerClaimed(networkA);
    const record = (await openRegistry(env()).byId(networkA))!;

    const response = await deleteWith(record.revision - 1, ADMIN_PASSWORD);

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "revision_conflict" } });
    expect(await openRegistry(env()).byId(networkA)).not.toBeNull();
  });

  it("answers 403 reauthentication_failed for a wrong password, even with a stale revision", async () => {
    await registerClaimed(networkA);
    const record = (await openRegistry(env()).byId(networkA))!;

    const response = await deleteWith(record.revision - 1, "wrong-password-example");

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "reauthentication_failed" } });
  });
});
