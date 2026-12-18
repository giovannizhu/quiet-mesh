import { webcrypto } from "node:crypto";
import { handleSetup } from "@server/pages/multi-handlers";
import { sha256Base64Url } from "@server/pages/network-security";
import { NOTIFICATION_PURGE_TIMEOUT_MS } from "@server/pages/network-upstream";
import { openRegistry } from "@server/pages/network-registry";
import type { GrantPurpose, PagesEnv } from "@server/pages/types";
import { fakeBackend, type BackendRoute } from "./fake-backend";
import { SqliteD1 } from "./sqlite-d1";

// Claiming a Network starts it from a clean slate on its backend: once the Registry has
// saved the claim, the BFF asks the backend, best effort, to purge Notification channels
// left over from an earlier claim (a Registry delete whose purge failed). The claim never
// fails because of the purge; the owner is warned instead. Reset and rebind purge nothing.

const networkA = "aaaaaaaaaaaaaaaa";
const upstreamOrigin = "https://zt-api.example.test";
const ORIGIN = "https://console.test";
const OWNER_PASSWORD = "owner-password-example";
const TOKEN = "claim-token-example-".padEnd(43, "x");
const now = Date.now();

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
    SESSION_SECRET: "claim-purge-session-secret",
    NETWORK_CONFIG_KEY_V1: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    UPSTREAM_HOST_SUFFIXES: "example.test",
    NETWORKS_DB: database as unknown as D1Database,
    APP_ENV: "preview",
    ...extra,
  };
}

/** A pending Network with a live claim link for TOKEN. */
async function pendingWithClaimLink(environment: PagesEnv = env(), purpose: GrantPurpose = "claim"): Promise<void> {
  const registry = openRegistry(environment, { now: () => now });
  await registry.create({ networkId: networkA, publicRef: "R".repeat(22), privateLabel: "" });
  await registry.issueLink((await registry.byId(networkA))!, {
    id: crypto.randomUUID(),
    hash: await sha256Base64Url(TOKEN),
    purpose,
    expiresAt: now + 60_000,
  });
}

interface BackendBehaviour {
  capabilities?: string[];
  purge?: BackendRoute;
}

/** Network A's backend; each purge it receives carries the Registry status of the Network at that moment. */
function stubBackend(behaviour: BackendBehaviour = {}) {
  const statuses: Array<string | null> = [];
  const backend = fakeBackend({
    networkId: networkA,
    capabilities: behaviour.capabilities ?? ["audit", "notifications"],
    onCall: async () => {
      statuses.push((await openRegistry(env()).byId(networkA))?.status ?? null);
    },
    routes: {
      "DELETE /v1/notifications/channels": behaviour.purge
        ?? (() => ({ purged: 1, channelIds: ["0123456789abcdef"], requestId: "upstream-req" })),
    },
  });
  return {
    ...backend,
    purges: () => backend.calls.flatMap((call, index) => (
      call.method === "DELETE" ? [{ ...call, status: statuses[index] }] : []
    )),
  };
}

function claim(environment: PagesEnv = env(), fields: Record<string, unknown> = {}): Promise<Response> {
  const body = environment.LOCAL_BACKEND
    ? { token: TOKEN, password: OWNER_PASSWORD, ...fields }
    : { token: TOKEN, password: OWNER_PASSWORD, upstreamOrigin, bffBearer: "bearer-example-a", ...fields };
  return handleSetup(new Request(`${ORIGIN}/api/setup/claim`, {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }), environment, "claim");
}

describe("Claiming a Network purges Notification channels left on its backend", () => {
  it("purges with reason network_claimed once the claim is saved", async () => {
    await pendingWithClaimLink();
    const backend = stubBackend();

    const response = await claim();

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ authenticated: true, context: { networkId: networkA } });
    expect(body).not.toHaveProperty("warning");
    const purges = backend.purges();
    expect(purges).toHaveLength(1);
    expect(purges[0]).toMatchObject({
      url: `${upstreamOrigin}/v1/notifications/channels`,
      body: { reason: "network_claimed" },
      status: "active",
    });
    expect(purges[0]!.headers.get("Authorization")).toBe("Bearer bearer-example-a");
    expect(purges[0]!.headers.get("X-ZT-Network-ID")).toBe(networkA);
    // Claiming is an owner action, so the purged channels are recorded as the owner's.
    expect(purges[0]!.headers.get("X-Actor")).toBe("owner");
  });

  it("does not call the purge route on a backend without the notifications capability", async () => {
    await pendingWithClaimLink();
    const backend = stubBackend({ capabilities: ["audit"] });

    const response = await claim();

    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty("warning");
    expect(backend.calls.map((call) => call.method)).toEqual(["GET"]);
  });

  it.each([
    ["a backend error (500)", () => Response.json(
      { error: { code: "internal_error", message: "internal server error" } },
      { status: 500, headers: { "X-ZT-Network-ID": networkA } },
    )],
    ["a backend without the purge route (405)", () => Response.json(
      { error: { code: "method_not_allowed", message: "method not allowed" } },
      { status: 405, headers: { "X-ZT-Network-ID": networkA } },
    )],
    ["a backend answering for another Network", () => Response.json(
      { purged: 1, channelIds: ["0123456789abcdef"] },
      { headers: { "X-ZT-Network-ID": "bbbbbbbbbbbbbbbb" } },
    )],
    ["a backend unreachable by the time it purges", () => {
      throw new TypeError("connect ECONNREFUSED");
    }],
  ])("still claims after %s, and warns that channels may remain", async (_name, purge) => {
    await pendingWithClaimLink();
    const backend = stubBackend({ purge });

    const response = await claim();

    expect(response.status).toBe(200);
    expect(response.headers.get("Set-Cookie")).toBeTruthy();
    expect(await response.json()).toMatchObject({
      authenticated: true,
      context: { networkId: networkA },
      warning: "notification_channels_may_remain",
    });
    expect(backend.purges()).toHaveLength(1);
    expect((await openRegistry(env()).byId(networkA))!.status).toBe("active");
  });

  it("gives up on a purge that does not answer within the purge timeout, and still claims", async () => {
    await pendingWithClaimLink();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const backend = stubBackend({
      purge: ({ signal }) => new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }),
    });

    const pending = claim();
    await vi.waitFor(() => expect(backend.purges()).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(NOTIFICATION_PURGE_TIMEOUT_MS);
    const response = await pending;

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ warning: "notification_channels_may_remain" });
  });

  it.each([
    ["an unknown link", { token: "unknown-token-example-".padEnd(43, "y") }],
    ["a weak owner password", { password: "short" }],
    ["an upstream outside the allowed hosts", { upstreamOrigin: "https://zt-api.elsewhere.example" }],
  ])("purges nothing when the claim is refused for %s", async (_name, fields) => {
    await pendingWithClaimLink();
    const backend = stubBackend();

    const response = await claim(env(), fields);

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(backend.purges()).toEqual([]);
    expect((await openRegistry(env()).byId(networkA))!.status).toBe("pending_claim");
  });

  it("purges nothing when the claim link has expired", async () => {
    await pendingWithClaimLink();
    const backend = stubBackend();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now + 120_000);

    const response = await claim();

    expect(response.status).toBe(410);
    expect(backend.fetchMock).not.toHaveBeenCalled();
  });

  it("purges nothing when the backend cannot be verified for the claim", async () => {
    await pendingWithClaimLink();
    const fetchStub = vi.fn(async () => {
      throw new TypeError("connect ECONNREFUSED");
    });
    vi.stubGlobal("fetch", fetchStub);

    const response = await claim();

    expect(response.status).toBe(502);
    expect(fetchStub).toHaveBeenCalledTimes(1);
    expect((await openRegistry(env()).byId(networkA))!.status).toBe("pending_claim");
  });

  it.each(["reset", "rebind"] as const)("purges nothing on %s", async (purpose) => {
    await pendingWithClaimLink();
    stubBackend();
    expect((await claim()).status).toBe(200);
    const record = (await openRegistry(env()).byId(networkA))!;
    const token = `${purpose}-token-example-`.padEnd(43, "z");
    await openRegistry(env()).issueLink(record, {
      id: crypto.randomUUID(),
      hash: await sha256Base64Url(token),
      purpose,
      expiresAt: Date.now() + 60_000,
    });
    const backend = stubBackend();

    const body = purpose === "reset"
      ? { token, password: "owner-password-example-2" }
      : { token, currentPassword: OWNER_PASSWORD, upstreamOrigin, bffBearer: "bearer-example-b" };
    const response = await handleSetup(new Request(`${ORIGIN}/api/setup/${purpose}`, {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }), env(), purpose);

    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty("warning");
    expect(backend.purges()).toEqual([]);
  });

  it("purges on the local backend in the Docker deployment", async () => {
    const localBackend = { upstreamOrigin: "http://127.0.0.1:18090", bffBearer: "local-backend-bearer-example" };
    const docker = env({ LOCAL_BACKEND: localBackend });
    await pendingWithClaimLink(docker);
    const backend = stubBackend();

    const response = await claim(docker);

    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty("warning");
    const purge = backend.purges()[0]!;
    expect(purge).toMatchObject({
      url: "http://127.0.0.1:18090/v1/notifications/channels",
      body: { reason: "network_claimed" },
    });
    expect(purge.headers.get("Authorization")).toBe("Bearer local-backend-bearer-example");
  });
});
