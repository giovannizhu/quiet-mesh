import { webcrypto } from "node:crypto";
import { networkBackend, savedNetworkBackend } from "@server/pages/network-upstream";
import type { NetworkRecord, PagesEnv } from "@server/pages/types";
import { fakeBackend, scopedJson } from "./fake-backend";
import { EXAMPLE_UPSTREAM } from "./registry-fixtures";

const config = { upstreamOrigin: "https://api.example.test", bffBearer: "network-secret" };
const networkId = "deadbeef00c0ffee";
const request = () => new Request("https://console.test/api/network/x/members");

beforeEach(() => vi.stubGlobal("crypto", webcrypto));
afterEach(() => vi.unstubAllGlobals());

describe("a Network's backend", () => {
  it("sends the network identity, forbids redirect following, and validates the discovery response", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({
      apiVersion: 1,
      networkId,
      controllerNodeId: networkId.slice(0, 10),
      managedSubnet: "192.0.2.0/24",
      usableIpRange: { first: "192.0.2.1", last: "192.0.2.254" },
    }, { headers: { "X-ZT-Network-ID": networkId } }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await networkBackend(new Request("https://console.test/api/setup/claim"), networkId, config).policy();
    expect(result).not.toBeInstanceOf(Response);
    const [, init] = fetchMock.mock.calls[0]!;
    expect(init?.redirect).toBe("manual");
    expect(new Headers(init?.headers).get("X-ZT-Network-ID")).toBe(networkId);
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer network-secret");
    expect(new Headers(init?.headers).get("User-Agent")).toBe("zt-pages-backend/1.0");
  });

  it("rejects redirects and mismatched network response headers", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, {
      status: 302,
      headers: { Location: "https://evil.test" },
    })));
    const redirect = await networkBackend(request(), networkId, config).send({ method: "GET", path: "/v1/members" });
    expect(redirect.status).toBe(502);
    expect(await redirect.text()).toContain("upstream_redirect_rejected");

    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ members: [] }, {
      headers: { "X-ZT-Network-ID": "aaaaaaaaaaaaaaaa" },
    })));
    const mismatch = await networkBackend(request(), networkId, config).send({ method: "GET", path: "/v1/members" });
    expect(mismatch.status).toBe(502);
    expect(await mismatch.text()).toContain("network_identity_mismatch");
  });

  it("rejects a discovery range outside the declared subnet", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      apiVersion: 1,
      networkId,
      controllerNodeId: networkId.slice(0, 10),
      managedSubnet: "192.0.2.0/24",
      usableIpRange: { first: "198.51.100.1", last: "198.51.100.254" },
    }, { headers: { "X-ZT-Network-ID": networkId } })));
    const response = await networkBackend(new Request("https://console.test/api/setup/claim"), networkId, config).policy();
    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(502);
  });

  it.each([
    ["192.0.2.0/31", "192.0.2.0", "192.0.2.1"],
    ["192.0.2.0/32", "192.0.2.0", "192.0.2.0"],
    ["192.0.2.0/24", "192.0.2.0", "192.0.2.254"],
    ["192.0.2.0/24", "192.0.2.1", "192.0.2.255"],
  ])("rejects unusable discovery range %s %s-%s", async (managedSubnet, first, last) => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      apiVersion: 1,
      networkId,
      controllerNodeId: networkId.slice(0, 10),
      managedSubnet,
      usableIpRange: { first, last },
    }, { headers: { "X-ZT-Network-ID": networkId } })));

    const response = await networkBackend(new Request("https://console.test/api/setup/claim"), networkId, config).policy();
    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(502);
  });

  it("preserves bounded business errors that deliberately omit the identity header", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      error: { code: "state_conflict", message: "成员状态已改变" },
      requestId: "upstream-request",
    }, {
      status: 409,
      headers: { "X-Request-ID": "upstream-request" },
    })));

    const response = await networkBackend(
      new Request("https://console.test/api/network/x/members/a/reject"),
      networkId,
      config,
    ).send({ method: "POST", path: "/v1/members/aaaaaaaaaa/reject", body: {} });
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "state_conflict", message: "成员状态已改变" },
      requestId: "upstream-request",
    });
  });

  it("maps an invalid backend bearer to infrastructure failure instead of owner logout", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      error: { code: "unauthorized", message: "Unauthorized" },
      requestId: "upstream-auth",
    }, { status: 401, headers: { "X-Request-ID": "upstream-auth" } })));

    const response = await networkBackend(request(), networkId, config).send({ method: "GET", path: "/v1/members" });
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "upstream_auth_failed" },
      requestId: "upstream-auth",
    });
  });

  it("discovers the backend once per request however often it is asked", async () => {
    const fake = fakeBackend({
      networkId,
      capabilities: ["notifications", "peers"],
      routes: {
        "/v1/peers": () => ({ peers: [] }),
        "DELETE /v1/notifications/channels": () => ({ purged: 2 }),
      },
    });
    const backend = networkBackend(request(), networkId, config, { requires: "peers" });

    expect(await backend.policy()).toMatchObject({ capabilities: ["notifications", "peers"] });
    expect((await backend.send({ method: "GET", path: "/v1/peers" })).status).toBe(200);
    expect(await backend.purgeChannels("network_removed", "admin")).toEqual({ status: "purged", channels: 2 });

    expect(fake.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "GET /v1/network",
      "GET /v1/peers",
      "DELETE /v1/notifications/channels",
    ]);
  });

  it.each([
    ["networkConfig", "后端未提供网络配置功能"],
    ["notifications", "后端未提供通知功能"],
    ["peers", "后端未提供连接信息功能"],
  ] as const)("answers 404 capability_unavailable without calling a backend that lacks %s", async (capability, message) => {
    const fake = fakeBackend({ networkId, capabilities: ["audit"], fallback: () => ({ ok: true }) });

    const response = await networkBackend(request(), networkId, config, { requires: capability })
      .send({ method: "GET", path: "/v1/anything" });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "capability_unavailable", message } });
    expect(fake.requests()).toEqual([]);
  });

  it("purges Notification channels with the reason and actor, or reports why it could not", async () => {
    const fake = fakeBackend({
      networkId,
      capabilities: ["notifications"],
      routes: { "DELETE /v1/notifications/channels": () => ({ purged: 1 }) },
    });
    expect(await networkBackend(request(), networkId, config).purgeChannels("network_claimed", "owner"))
      .toEqual({ status: "purged", channels: 1 });
    const [purge] = fake.requests();
    expect(purge!.body).toEqual({ reason: "network_claimed" });
    expect(purge!.headers.get("X-Actor")).toBe("owner");

    fakeBackend({ networkId, capabilities: ["audit"] });
    expect(await networkBackend(request(), networkId, config).purgeChannels("network_removed", "admin"))
      .toEqual({ status: "not_needed" });

    fakeBackend({
      networkId,
      capabilities: ["notifications"],
      routes: { "DELETE /v1/notifications/channels": () => scopedJson("aaaaaaaaaaaaaaaa", { purged: 1 }) },
    });
    expect(await networkBackend(request(), networkId, config).purgeChannels("network_removed", "admin"))
      .toEqual({ status: "failed" });
  });
});

describe("a Network's saved backend", () => {
  const env: PagesEnv = {
    SESSION_SECRET: "upstream-session-secret",
    NETWORK_CONFIG_KEY_V1: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    UPSTREAM_HOST_SUFFIXES: "example.test",
  };
  const unconfigured = {
    networkId,
    configKeyVersion: null,
    configNonce: null,
    configCiphertext: null,
  } as NetworkRecord;

  it("answers 503 network_not_configured from every use, without calling anything", async () => {
    const fake = fakeBackend({ networkId, capabilities: ["notifications"] });
    const backend = savedNetworkBackend(request(), env, unconfigured);

    const policy = await backend.policy();
    expect(policy).toBeInstanceOf(Response);
    expect((policy as Response).status).toBe(503);
    const sent = await backend.send({ method: "GET", path: "/v1/members" });
    await expect(sent.json()).resolves.toMatchObject({ error: { code: "network_not_configured" } });
    expect(await backend.purgeChannels("network_removed", "admin")).toEqual({ status: "failed" });
    expect(fake.calls).toEqual([]);
  });

  it("uses Docker's local backend whatever the record holds", async () => {
    const fake = fakeBackend({ networkId, fallback: () => ({ members: [] }) });
    const local = { upstreamOrigin: EXAMPLE_UPSTREAM, bffBearer: "local-bearer" };

    const response = await savedNetworkBackend(request(), { ...env, LOCAL_BACKEND: local }, unconfigured)
      .send({ method: "GET", path: "/v1/members" });

    expect(response.status).toBe(200);
    expect(fake.calls[0]!.url).toBe(`${EXAMPLE_UPSTREAM}/v1/members`);
    expect(fake.calls[0]!.headers.get("Authorization")).toBe("Bearer local-bearer");
  });
});
